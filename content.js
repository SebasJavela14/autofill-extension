// AutoFill content script — injected on all pages at document_idle
(function () {
  if (window.__autofillV5Loaded) return;
  window.__autofillV5Loaded = true;

  // ─── Shadow-DOM-piercing query helpers ────────────────────────────────────
  // Many ATS forms (e.g. SmartRecruiters' oneclick-ui, built with Stencil web
  // components) render their inputs inside shadow roots. A plain
  // document.querySelectorAll never sees those elements, so we recurse through
  // every shadow root to collect matches across the whole composed tree.
  function deepQueryAll(selector, root = document) {
    const results = [];
    const seen = new Set();
    (function traverse(node) {
      node.querySelectorAll(selector).forEach(el => {
        if (!seen.has(el)) { seen.add(el); results.push(el); }
      });
      node.querySelectorAll('*').forEach(el => {
        if (el.shadowRoot) traverse(el.shadowRoot);
      });
    })(root);
    return results;
  }

  // ─── React-safe value injector ────────────────────────────────────────────
  function setNativeValue(el, value) {
    const proto =
      el.tagName === 'TEXTAREA'
        ? window.HTMLTextAreaElement.prototype
        : window.HTMLInputElement.prototype;

    const descriptor = Object.getOwnPropertyDescriptor(proto, 'value');
    try {
      if (descriptor && descriptor.set) {
        descriptor.set.call(el, value);
      } else {
        el.value = value;
      }
    } catch (_) {
      // Native setter rejected the value (e.g. type="number" receiving a URL).
      // Fall back to a direct assignment so the rest of autofill keeps running.
      try { el.value = value; } catch (_2) { return; }
    }

    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }

  // ─── Context extraction ───────────────────────────────────────────────────
  // Collects the textual signals associated with a form element into one string.
  //
  // Signals come in two strengths. STRONG signals are explicitly wired to the
  // element (label[for], wrapping <label>, aria-label(ledby), a container's own
  // <legend>). The parent-walk fallback is WEAK: it scrapes nearby text and can
  // pick up an *adjacent question's* label on flat forms, which once made a
  // "desired hourly compensation" field receive the portfolio URL. So: when any
  // strong signal exists the walk is skipped entirely, and when we do have to
  // walk, we only look backwards (question text precedes its field) and stop at
  // the previous field's container so its label can't bleed in.
  function getContext(el) {
    const parts = [];
    let strong = false;

    // The element's own root — a ShadowRoot when the field is inside a web
    // component, otherwise the document. Label lookups must be scoped here:
    // document.querySelector can't reach a label living inside a shadow root.
    const root = el.getRootNode();

    // Label via for="id"
    if (el.id) {
      const label = root.querySelector(`label[for="${CSS.escape(el.id)}"]`);
      if (label && label.textContent.trim()) { parts.push(label.textContent); strong = true; }
    }

    // Wrapping label (only counts as strong when el itself isn't the label —
    // getContext is also called on group containers, e.g. a radio's parent)
    const closestLabel = el.closest('label');
    if (closestLabel) {
      parts.push(closestLabel.textContent);
      if (closestLabel !== el && closestLabel.textContent.trim()) strong = true;
    }

    // Attributes
    ['aria-label', 'aria-labelledby', 'placeholder', 'name', 'id', 'autocomplete', 'data-field-name', 'data-label'].forEach(attr => {
      const v = el.getAttribute(attr);
      if (v) parts.push(v);
    });
    if ((el.getAttribute('aria-label') || '').trim()) strong = true;

    // aria-labelledby target text
    const labelledBy = el.getAttribute('aria-labelledby');
    if (labelledBy) {
      labelledBy.split(/\s+/).forEach(id => {
        const ref = (root.getElementById ? root.getElementById(id) : document.getElementById(id));
        if (ref && ref.textContent.trim()) { parts.push(ref.textContent); strong = true; }
      });
    }

    const isLabelLike = s => /^(label|span|div|p|legend|h\d)$/i.test(s.tagName);
    const holdsField = s => !!s.querySelector('input, select, textarea');

    // Group containers (fieldset / role=group|radiogroup) carry their question
    // in their own children (<legend>, heading divs) — the parent walk below
    // only looks at ancestors and would miss it.
    if (/^fieldset$/i.test(el.tagName) || /^(group|radiogroup)$/i.test(el.getAttribute('role') || '')) {
      Array.from(el.children).forEach(child => {
        if (isLabelLike(child) && !holdsField(child) && child.textContent.trim()) {
          parts.push(child.textContent.substring(0, 160));
          strong = true;
        }
      });
    }

    // Weak fallback: walk up to 3 parent levels for surrounding text
    if (!strong) {
      let node = el.parentElement;
      let cursor = el;
      for (let i = 0; i < 3 && node; i++) {
        // Only grab direct text nodes, not the entire subtree (avoids noise)
        Array.from(node.childNodes).forEach(child => {
          if (child.nodeType === Node.TEXT_NODE) parts.push(child.textContent);
        });
        const children = Array.from(node.children);
        const idx = children.indexOf(cursor);
        // Backwards: collect label-like siblings until the previous question's
        // field container — that boundary is what stops cross-question bleed.
        for (let j = idx - 1; j >= 0; j--) {
          const sib = children[j];
          if (holdsField(sib)) break;
          if (isLabelLike(sib)) parts.push(sib.textContent.substring(0, 120));
        }
        // Forwards (immediate container only): radio/checkbox options carry
        // their label AFTER the input; other fields may have a short unit
        // suffix ("/hour", "USD"). Long trailing text is the next question.
        if (i === 0) {
          const isOption = /^(radio|checkbox)$/.test(el.type || '');
          for (let j = idx + 1; j < children.length; j++) {
            const sib = children[j];
            if (holdsField(sib)) break;
            if (!isLabelLike(sib)) continue;
            const text = sib.textContent.trim();
            if (!isOption && text.length > 30) break;
            parts.push(text.substring(0, 120));
            if (isOption) break;
          }
        }
        cursor = node;
        node = node.parentElement;
      }
    }

    return parts.join(' ').toLowerCase().replace(/\s+/g, ' ').trim();
  }

  // ─── Fuzzy keyword match ──────────────────────────────────────────────────
  // Keywords match at word boundaries: 'state' hits "State / Province" but not
  // "real estate" or "statement" (a raw-substring match once filled the province
  // into a "what excites you about our mission" question). A trailing '*' opts
  // a keyword into stem matching: 'day*' hits "days", 'librar*' hits
  // "libraries". Punctuation and '_' count as boundaries, so 'name' still
  // matches an attribute like first_name.
  const kwCache = {};
  function kwToRegex(kw) {
    let body = kw;
    const stem = body.endsWith('*');
    if (stem) body = body.slice(0, -1);
    const escaped = body.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const left = /^[a-z0-9]/.test(body) ? '(?<![a-z0-9])' : '';
    const right = !stem && /[a-z0-9]$/.test(body) ? '(?![a-z0-9])' : '';
    return new RegExp(left + escaped + right);
  }
  function has(ctx, keywords) {
    return keywords.some(kw => (kwCache[kw] || (kwCache[kw] = kwToRegex(kw))).test(ctx));
  }

  function hasNot(ctx, keywords) {
    return !has(ctx, keywords);
  }

  // Detects a genuine United-States reference. Deliberately does NOT treat a bare
  // "us" token as a match, so it won't fire on "work for us" (= our company) or on
  // words that merely contain the letters us (previous, business, status, focus…).
  // "Are you authorized to work for us in the country you stated?" → false.
  // "Are you authorized to work in the US?" → true.
  function mentionsUS(ctx) {
    return /\b(usa|u\.s\.?a?\.?|united states|america)\b/.test(ctx) ||
           /\b(the|in|within|to|a)\s+u\.?s\.?\b/.test(ctx);
  }

  // EDIT ME: these defaults assume someone based outside the US/UK/Canada/AU
  // with no work authorization in those countries. Any *other specific country*
  // named in an authorization question → No. Adjust for your own situation.
  function mentionsForeignCountry(ctx) {
    return mentionsUS(ctx) || /\b(canada|canadian|uk|united kingdom|australia|australian)\b/.test(ctx);
  }

  // ─── Shared Yes/No decision for boolean questions ─────────────────────────
  // One place to answer pure yes/no questions, reused by radios, selects, custom
  // dropdowns AND custom button toggles so the same question is answered the same
  // way regardless of how the widget is rendered. Returns 'yes' | 'no' | null.
  //
  // ⚠️ EDIT ME: the answers below are opinionated career/eligibility defaults
  // (work authorization, relocation, design-systems experience, etc.). They are
  // NOT read from profile.json — review every branch and change it to match your
  // own answers before relying on this. See README → "Personal answers in code".
  function decideYesNo(ctx) {
    // Work authorization / right to work — US-specific is No, anywhere else Yes
    if (has(ctx, ['authorized', 'authorised', 'legally authorized', 'legally permitted',
        'permitted to work', 'eligible to work', 'right to work', 'legal right to work',
        'work authorization', 'work permit', 'legally allowed to work'])) {
      return mentionsForeignCountry(ctx) ? 'no' : 'yes';
    }
    // Visa sponsorship
    if (has(ctx, ['sponsor*', 'require visa'])) return 'yes';
    // Independently led end-to-end design in an Agile environment
    if (has(ctx, ['discovery through delivery', 'discovery to delivery', 'independently led']) &&
        has(ctx, ['agile', 'end-to-end', 'end to end'])) return 'yes';
    // US citizenship — default No; only answer when it's clearly about the US
    if (has(ctx, ['citizen*', 'nationality']) && mentionsUS(ctx)) return 'no';
    // Based in / located in Latin America
    if (has(ctx, ['latin america', 'latinoamérica', 'latinoamerica', 'latam'])) return 'yes';
    // Startup experience
    if (has(ctx, ['startup*', 'start-up*', 'start up', 'early-stage', 'early stage'])) return 'yes';
    // Available for an initial full-time / fixed-length contract
    if (has(ctx, ['available for an initial', 'initial full-time', 'initial full time', 'months contract', 'month contract', 'full-time contract', 'full time contract'])) return 'yes';
    // Hands-on experience designing for both mobile and web products
    if (has(ctx, ['mobile and web', 'web and mobile'])) return 'yes';
    // Currently within the US
    if (has(ctx, ['within us', 'within the us', 'located in the us', 'us based', 'us-based', 'reside in the us']) && mentionsUS(ctx)) return 'no';
    // Planning / willing to relocate
    if (has(ctx, ['relocat*', 'willing to move'])) return 'no';
    // Built or maintained a design system
    if (has(ctx, ['built or maintained a design system', 'maintained a design system', 'built a design system'])) return 'yes';
    // eCommerce design experience (product pages, landing pages, checkout flows)
    if (has(ctx, ['ecommerce', 'e-commerce', 'checkout flow*', 'product page*', 'landing page*']) &&
        has(ctx, ['design*', 'experience*'])) return 'yes';
    // Shopify / eCommerce platform experience
    if (has(ctx, ['shopify'])) return 'yes';
    // Conversion-rate / sales / performance-driven design experience
    if (has(ctx, ['conversion rate', 'conversion-rate', 'sales', 'performance results']) &&
        has(ctx, ['design*'])) return 'yes';
    // English-speaking environment (not a proficiency-level question)
    if (has(ctx, ['english speaking', 'english-speaking', 'speak english']) && hasNot(ctx, ['level', 'proficiency'])) return 'yes';
    return null;
  }

  // ─── Option value matcher ─────────────────────────────────────────────────
  // Avoids substring false-positives like 'male' → 'female', 'man' → 'woman'.
  // Short tokens (≤6 chars) use word-boundary matching; longer phrases use substring.
  function matchesTarget(optionText, target) {
    const s = optionText.toLowerCase().trim();
    const t = target.toLowerCase().trim();
    if (s === t) return true;
    if (t.length <= 6) {
      const escaped = t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      return new RegExp(`\\b${escaped}\\b`).test(s);
    }
    return s.includes(t);
  }

  // ─── Answers that come from the profile ───────────────────────────────────
  // Demographic, salary, country and timezone options are never hardcoded: they
  // are built from profile.json, and a blank value means the question is skipped.
  const DECLINE = ['prefer not', 'decline', 'rather not', 'wish to answer', 'want to answer'];
  const NO_PHRASES = {
    // Specific phrases first: a bare 'no' also matches 'I do not want to answer'
    disability: ['not have a disability', 'do not have a disability', 'no disability', 'not disabled', 'no '],
    veteran: ['no military', 'not a veteran', 'i am not', 'no '],
  };

  function ownAnswer(p, key) {
    const v = String(p[key] || '').trim();
    if (!v) return [];
    if (/^(prefer not|decline|rather not)/i.test(v)) return DECLINE;
    if (/^no$/i.test(v) && NO_PHRASES[key]) return NO_PHRASES[key];
    return [v];
  }

  function salaryOptions(p) {
    return [p.salaryMonthlyUSD, p.salaryYearlyUSD].filter(Boolean).map(String)
      .flatMap(n => [n, n.replace(/\B(?=(\d{3})+$)/g, ',')]);
  }

  // "Europe (UTC+0, Lisbon)" → utc+0, utc +0, gmt+0, then the city and country
  function timezoneOptions(p) {
    const m = /(?:utc|gmt)\s*([+-]\s*\d{1,2})/i.exec(p.timezone || '');
    const offset = m && m[1].replace(/\s/g, '');
    return [...(offset ? [`utc${offset}`, `utc ${offset}`, `gmt${offset}`] : []), p.city, p.country].filter(Boolean);
  }

  // ─── Text field matching ──────────────────────────────────────────────────
  function matchTextField(el, p) {
    const t = (el.getAttribute('type') || '').toLowerCase();
    const ctx = getContext(el);

    // Years of experience by specific skill — checked first since these are often
    // type="number" fields, which the constrained-type guard below would otherwise skip.
    // Order matters: all three questions share the word "design", so check the most
    // specific phrase first to avoid cross-answering the wrong field.
    if (has(ctx, ['years of work experience', 'years of experience', 'how many years', 'años de experiencia'])) {
      if (has(ctx, ['design system*'])) return p.yearsDesignSystems || null;
      if (has(ctx, ['human centered ai', 'human-centered ai', 'human centered design', 'ai design'])) return p.yearsHumanCenteredAI || null;
      // "Product Design" and any other unspecified skill fall back to general experience
      return p.yearsExperience;
    }

    // Availability / rate questions — often type="number" stepper inputs, so they
    // must be matched before the constrained-type guard below skips them.
    // Start availability in days ("How soon can you start the work? (in days)")
    if (has(ctx, ['how soon can you start', 'soon can you start', 'start the work']) && has(ctx, ['day*', 'día*', 'dia*'])) return p.noticePeriodDays || null;
    // Weekly availability ("How many hours per week are you available to work?")
    if (has(ctx, ['hours per week', 'hours a week', 'hours/week', 'weekly hours', 'horas por semana', 'horas a la semana'])) return p.hoursPerWeek || null;
    // Expected hourly rate ("What is your expected hourly rate/compensation in USD?")
    if (has(ctx, ['hourly rate', 'hourly compensation', 'rate per hour', 'compensation per hour', 'per hour', '/hour', 'tarifa por hora'])) return p.hourlyRateUSD || null;

    // Availability for an initial full-time contract — free-text variant
    // ("Are you available for an initial full-time (8h per day) 3 months contract?")
    if (has(ctx, ['available for an initial', 'initial full-time', 'initial full time', 'months contract', 'month contract'])) return p.availableFullTimeContract || null;

    // Salary — matched before the constrained-type guard (salary fields are often
    // type="number") and before any link matcher, so a nearby portfolio/website
    // question can never outrank a money question. Combined country+salary
    // questions are excluded — they get the long-form answer further down.
    if (has(ctx, ['salary', 'salario', 'compensation', 'expected pay', 'desired pay', 'wage*']) &&
        hasNot(ctx, ['country and salary', 'salary expectations'])) {
      if (has(ctx, ['colombian peso*', 'peso*', 'cop', 'colombian'])) return p.salaryMonthlyCOP;
      if (has(ctx, ['british', '£', 'gbp', 'pound*', 'sterling'])) return p.salaryMonthlyGBP || null;
      if (has(ctx, ['year*', 'annual*', 'anual*'])) return p.salaryYearlyUSD;
      if (has(ctx, ['hour*', 'hora*'])) return p.hourlyRateUSD;
      return p.salaryMonthlyUSD;
    }

    // Current gross salary in COP
    if (has(ctx, ['gross salary', 'salario bruto', 'colombian pesos', 'pesos colombianos'])) return p.salaryMonthlyCOP;

    // Short self-introduction ("Preséntate" / introduce yourself in N characters)
    if (has(ctx, ['preséntate', 'presentate', 'introduce yourself', 'introduce te', 'tell us about yourself', 'about yourself'])) {
      return p.presentationIntro140 || null;
    }

    // Skip constrained input types that can't accept arbitrary text / URLs
    if (['number', 'date', 'datetime-local', 'time', 'month', 'week', 'range', 'color'].includes(t)) return null;

    // AI software / tools — checked early so the generic "name" matcher below
    // can't hijack questions like "...please share name of software".
    if (has(ctx, ['artificial intelligence', 'ai software', 'ai tool*', 'ai improve', 'how have ai', 'use ai', 'used ai', 'using ai'])) {
      return p.pendingAITools || null;
    }

    // ── Long custom questions — matched EARLY so generic country/salary/name
    //    matchers below don't hijack them (their prompts contain those words). ──
    // Company-specific "why us" (checked before the generic why-company matcher)
    if (has(ctx, ['why do you want to work at epoch', 'work at epoch ai', 'epoch ai?'])) return p.answerWhyEpochAI || null;
    // Generic "why us / what excites you about our mission" motivation questions.
    // Company-specific by nature — left blank by default so the field is skipped
    // rather than mis-filled (these long prompts contain incidental words like
    // "company" or "opportunity" that would otherwise trigger generic matchers).
    if (has(ctx, ['excites you about', 'why do you want to work', 'why do you want to join', 'why are you interested in', 'about our mission', 'want to work here', 'motivates you to apply'])) return p.pendingWhyCompany || null;
    // Country + salary expectations combined (e.g. "indicate your country and salary
    // expectations") — must mention country, or plain salary questions get hijacked
    if (has(ctx, ['country and salary', 'salary expectations']) ||
        (has(ctx, ['country']) && has(ctx, ['salary per month', 'salary per annum']))) return p.pendingCountrySalary || null;
    // Years of design experience + proudest result
    if (has(ctx, ['experience in design do you have', 'result that you are most proud', 'most proud of'])) return p.pendingExperienceProud || null;
    // Client communication / "we deliver" fit question
    if (has(ctx, ['communicate with clients', 'we deliver', 'right role for you', 'this is the right role'])) return p.pendingClientCommunication || null;
    // Most impactful book
    if (has(ctx, ['book that has had', 'most profound impact on your career', 'impactful book', 'favourite book', 'favorite book'])) return p.pendingBookImpact || null;

    // Email — check first, strong signal
    if (has(ctx, ['email', 'e-mail', 'correo'])) return p.email;

    // First name (before last name check)
    if (
      has(ctx, ['first name', 'firstname', 'first_name', 'given name', 'given_name', 'fname', 'nombre']) &&
      hasNot(ctx, ['last', 'family', 'apellido', 'surname', 'full', 'completo'])
    ) return p.firstName;

    // Last name
    if (has(ctx, ['last name', 'lastname', 'last_name', 'apellido', 'family name', 'surname', 'lname'])) return p.lastName;

    // Full name (must not be company/school, and must not ask for the name
    // *of a thing* — e.g. "name of software", "project name", "tool name")
    if (
      has(ctx, ['full name', 'nombre completo', 'your name', 'full_name']) ||
      (has(ctx, ['name']) &&
        hasNot(ctx, ['first', 'last', 'company', 'school', 'employer', 'file', 'user*', 'account']) &&
        hasNot(ctx, ['name of', 'software*', 'tool*', 'product*', 'project*', 'application*', 'platform*', 'program*', 'pet*']))
    ) return p.fullName;

    // Phone — 'mobile' alone is too broad (matches "mobile platform", "mobile app", etc.)
    if (has(ctx, ['phone', 'mobile number', 'mobile no', 'telephone', 'telefono', 'número de teléfono', 'celular', 'tel.', 'tel:', ' tel '])) {
      const parent = el.parentElement;
      const siblingText = parent ? parent.textContent : '';
      // A country-code selector nearby shows "+351" or similar — field only wants local digits
      const hasFlagSelector = /\+\d{1,3}/.test(siblingText.replace(el.value, ''));
      return hasFlagSelector ? p.phoneNumber : p.phone;
    }

    // LinkedIn
    if (has(ctx, ['linkedin', 'linked in', 'linked-in', 'linked profile', 'linkedin profile', 'linkedin url', 'linkedin link'])) return p.linkedin;

    // Named social / code profiles — matched BEFORE the generic website/url rule,
    // which would otherwise dump the portfolio URL into every "<Platform> URL"
    // field (Twitter URL, GitHub URL, …). Each returns the profile's handle for
    // that platform, or null (→ field skipped) when it's unset — so a blank
    // platform is left empty rather than mis-filled with the portfolio.
    if (has(ctx, ['twitter', 'x.com', 'x (twitter)', 'x profile', 'x handle', 'x url'])) return p.twitter || null;
    if (has(ctx, ['github', 'git hub'])) return p.github || null;
    if (has(ctx, ['gitlab'])) return p.gitlab || null;
    if (has(ctx, ['dribbble', 'dribble'])) return p.dribbble || null;
    if (has(ctx, ['behance'])) return p.behance || null;
    if (has(ctx, ['instagram', 'instagram handle'])) return p.instagram || null;
    if (has(ctx, ['facebook'])) return p.facebook || null;
    if (has(ctx, ['medium.com', 'medium profile', 'medium url', 'medium handle'])) return p.medium || null;
    if (has(ctx, ['stack overflow', 'stackoverflow'])) return p.stackoverflow || null;
    // Other social/video platforms we hold no handle for — skip, never portfolio
    if (has(ctx, ['tiktok', 'youtube', 'twitch', 'threads url', 'mastodon'])) return null;

    // Portfolio / website — no bare 'web' token: it false-positives on questions
    // like "experience designing for web products". Reached only after the named
    // platforms above, so a bare "Portfolio URL" / "Other website" gets the
    // portfolio while "Twitter URL" etc. never do.
    if (has(ctx, ['portfolio', 'personal site', 'personal website', 'sitio web'])) return p.portfolio;
    if (has(ctx, ['website', 'url', 'web page', 'webpage']) && hasNot(ctx, ['company', 'employer', 'school'])) return p.portfolio;

    // Street address
    if (has(ctx, ['street', 'address line', 'address 1', 'address1', 'dirección', 'domicilio']) &&
        hasNot(ctx, ['city', 'state', 'province', 'postal', 'zip', 'country'])) return p.address;
    if (ctx.trim() === 'address' || (has(ctx, ['address']) &&
        hasNot(ctx, ['email', 'city', 'state', 'province', 'postal', 'zip', 'country', 'ip']))) return p.address;

    // State / Province
    if (has(ctx, ['state', 'province', 'region', 'estado', 'provincia']) &&
        hasNot(ctx, ['country', 'nation'])) return p.province;

    // Postal / ZIP code
    if (has(ctx, ['postal', 'zip', 'postcode', 'post code', 'código postal', 'cp'])) return p.postalCode;

    // City / location
    if (has(ctx, ['city', 'ciudad']) && hasNot(ctx, ['country', 'país', 'nation'])) return p.city;

    // Country
    if (has(ctx, ['country', 'país', 'pais', 'nation', 'nationality']) && hasNot(ctx, ['city'])) return p.country;

    // Location (combined)
    if (has(ctx, ['location', 'ubicación', 'where are you located', 'where do you live', 'where are you based'])) return p.location;

    // (Years of experience — handled earlier, before the type-skip guard)

    // Notice period / availability
    if (has(ctx, ['notice period', 'notice', 'when can you start', 'start date', 'available to start', 'availability'])) return p.noticePeriod;

    // (Salary family — handled earlier, before the type-skip guard)

    // AI software / tools list
    if (has(ctx, ['ai software', 'artificial intelligence', 'ai tools', 'ai tool', 'proficient in ai', 'name of software', 'ai proficient'])) return p.aiSoftwareList || null;

    // Contract or permanent availability
    if (has(ctx, ['contract or permanent', 'permanent or contract', 'contract or full', 'available for contract'])) return p.contractOrPermanent;

    // Current company
    if (
      has(ctx, ['current company', 'current employer', 'current organization']) ||
      (has(ctx, ['company', 'employer', 'organization']) && hasNot(ctx, ['previous', 'former', 'past', 'dream', 'target']))
    ) return p.currentCompany;

    // How did you hear
    if (has(ctx, ['how did you hear', 'how did you find', 'how did you learn', 'referral source', 'source of referral'])) return p.howDidYouHear;

    // Education
    if (has(ctx, ['degree', 'education level', 'highest education', 'highest degree', 'nivel educativo'])) return p.education;

    // Computer / hardware ("Do you have a computer? Please share details of it")
    if (has(ctx, ['have a computer', 'do you have a computer', 'own a computer',
        'personal computer', 'computer setup', 'computer specs']) ||
        (has(ctx, ['computer', 'laptop']) && hasNot(ctx, ['science*', 'engineer*', 'degree*']))) return p.computerDetails || null;

    // Tools / software proficiency list ("List the tools you are proficient in")
    if (has(ctx, ['tools you are proficient', 'tools are you proficient', "tools you're proficient",
        'list of the tools', 'list of tools', 'software you are proficient']) ||
        (has(ctx, ['proficient*']) && has(ctx, ['tool*', 'software*']))) return p.toolsProficient || null;

    // Relocation plans, free-text variant ("Are you planning to relocate soon? If so, where?")
    if (has(ctx, ['relocat*', 'planning to move'])) return p.relocatePlans || null;

    // Languages spoken ("What languages do you speak fluently?")
    if (has(ctx, ['languages do you speak', 'language do you speak', 'languages you speak',
        'what languages', 'spoken languages', 'languages spoken', 'idiomas'])) return p.languagesSpoken || null;

    // Specific device / model ("Please indicate the specific device you have")
    if (has(ctx, ['specific device', 'device you have', 'device you are using', 'which device',
        'device model', 'model of your device', 'indicate the specific'])) return p.deviceModel || null;

    // Introduction video link ("If you have prepared an introduction video, share the link")
    if (has(ctx, ['introduction video', 'intro video', 'video introduction', 'introductory video',
        'prepared a video', 'prepared an introduction', 'share your video', 'loom'])) return p.introVideoUrl || null;

    // Personality type, free-text variant (16personalities / MBTI)
    if (has(ctx, ['personality type', '16personalities', 'myers-briggs', 'myers briggs', 'mbti', 'personality test'])) return p.personalityType || null;

    // Timezone, free-text variant
    if (has(ctx, ['timezone', 'time zone', 'time-zone', 'zona horaria'])) return p.timezone || null;

    // ── Role / skill open questions ────────────────────────────────────────
    // Hands-on experience designing for both mobile and web products
    if (has(ctx, ['mobile and web', 'web and mobile', 'both mobile'])) return p.mobileWebExperience || null;
    // Motion design / video assets
    if (has(ctx, ['motion design', 'video asset*', 'motion video'])) return p.motionDesignAnswer || null;
    // Illustrations
    if (has(ctx, ['illustration*', 'ilustraci*'])) return p.illustrationsAnswer || null;

    // ── Pending questions — only filled when profile value is set ──────────
    if (has(ctx, ['design software', 'software experience', 'design tools', 'tools do you use', 'software do you'])) return p.pendingDesignSoftware || null;
    if (has(ctx, ['component librar*', 'ui librar*', 'design librar*', 'like to work with'])) return p.pendingComponentLibraries || null;
    if (has(ctx, ['strongest platform', 'platform are you strongest', 'want to grow in', 'web, windows', 'mac, and mobile'])) return p.pendingStrongestPlatform || null;
    if (has(ctx, ['involve developer*', 'when to involve', 'prefer to involve'])) return p.pendingInvolveDevelopers || null;
    if (has(ctx, ['feature you designed', 'full journey', 'user takes from', 'moment they realize', 'moment they'])) return p.pendingFeatureJourney || null;
    if (has(ctx, ['exciting tech', 'recently learned', 'excited about tech', 'most exciting technology'])) return p.pendingExcitingTech || null;
    // (AI tools / software is handled earlier, before the name matcher)
    if (has(ctx, ['1–2 product design', '1-2 product design', 'share.*project.*link', 'primary.*designer', 'sole designer', 'ux and ui'])) return p.pendingProjectCaseStudy || null;
    if (has(ctx, ['ui.*execution', 'visual execution', 'ui high quality', 'ui/visual'])) return p.pendingUIStrength || null;
    if (has(ctx, ['product decision', 'business outcome', 'what was the problem', 'what did you choose', 'improved a product metric', 'improved a metric'])) return p.pendingProductDecision || null;
    if (has(ctx, ['design process', 'research to final', 'from research to', 'describe your design process', 'briefly describe your design'])) return p.pendingDesignProcess || null;
    if (has(ctx, ['validate your design', 'validate design decisions', 'validate with real users', 'design decisions with real', 'validate designs with', 'before handoff'])) return p.pendingValidateDesign || null;
    if (has(ctx, ['design system*', 'built or maintained'])) return p.pendingDesignSystemBuilt || null;
    if (has(ctx, ['accessibility', 'accesibilidad', 'a11y'])) return p.pendingAccessibility || null;
    // (Epoch AI + generic why-company — handled in the early long-questions section)

    return null;
  }

  // ─── Select field matching ────────────────────────────────────────────────
  function matchSelect(el, p) {
    const ctx = getContext(el);
    const options = Array.from(el.options).filter(o => o.value !== '' && o.value !== '0');

    function pick(targets) {
      for (const target of targets) {
        const match = options.find(
          o => matchesTarget(o.text, target) || matchesTarget(o.value, target)
        );
        if (match) return match;
      }
      return null;
    }

    // Gender identity
    if (has(ctx, ['gender', 'género', 'genero']) && hasNot(ctx, ['transgender', 'non-binary', 'nonbinary', 'orientation'])) return pick(ownAnswer(p, 'gender'));

    // Transgender / non-binary / gender non-conforming
    if (has(ctx, ['transgender', 'non binary', 'non-binary', 'nonbinary', 'gender non-conforming', 'gender nonconforming'])) return pick(ownAnswer(p, 'transgender'));

    // Sexual orientation
    if (has(ctx, ['sexual orientation', 'orientation', 'sexuality', 'orientación sexual'])) return pick(ownAnswer(p, 'sexualOrientation'));

    // Race / ethnicity
    if (has(ctx, ['race', 'ethnic*', 'raza', 'hispanic', 'latino'])) return pick(ownAnswer(p, 'race'));

    // Disability
    if (has(ctx, ['disability', 'disabled', 'discapacidad'])) return pick(ownAnswer(p, 'disability'));

    // Veteran / military
    if (has(ctx, ['veteran', 'military', 'armed forces', 'veterano'])) return pick(ownAnswer(p, 'veteran'));

    // How did you hear
    if (has(ctx, ['how did you hear', 'how did you find', 'referral source', 'source'])) return pick(['linkedin']);

    // Work preference / type
    if (has(ctx, ['work preference', 'work type', 'workplace type', 'remote preference'])) return pick(['remote']);

    // Visa / sponsorship
    if (has(ctx, ['sponsor*', 'require visa'])) return pick(['yes']);

    // Legally permitted / authorized to work — always Yes
    if (has(ctx, ['legally permitted', 'permitted to work', 'legal permission', 'legalmente autorizado', 'autorizado para trabajar'])) return pick(['yes']);

    // Authorized to work in a specific foreign country (US, Canada, UK, Australia) — No
    if (has(ctx, ['authorized', 'authorised', 'work authorization', 'eligible to work', 'legally authorized', 'work permit']) &&
        mentionsForeignCountry(ctx)) return pick(['no']);

    // Authorized to work in the country stated — Yes (non-US)
    if (has(ctx, ['legally authorized', 'authorized to work', 'authorised to work',
        'eligible to work', 'work authorization', 'right to work', 'legally allowed to work'])) return pick(['yes']);

    // Country
    if (has(ctx, ['country', 'país', 'nation', 'nationality'])) return pick([p.country].filter(Boolean));

    // Notice period
    if (has(ctx, ['notice period', 'notice', 'when can you start', 'availability'])) return pick(['2 week', 'two week', 'immediately']);

    // Education / degree
    if (has(ctx, ['education', 'degree', 'highest degree', 'qualification'])) return pick(['bachelor', 'undergraduate', 'licenciatura', "bachelor's"]);

    // Salary range
    if (has(ctx, ['salary', 'compensation', 'pay range', 'expected salary'])) return pick(salaryOptions(p));

    // Timezone
    if (has(ctx, ['timezone', 'time zone', 'time-zone', 'zona horaria'])) return pick(timezoneOptions(p));

    // Personality type (16personalities / MBTI)
    if (has(ctx, ['personality', '16personalities', 'myers-briggs', 'myers briggs', 'mbti'])) return pick(ownAnswer(p, 'personalityType'));

    // Device type
    if (has(ctx, ['type of device', 'what device', 'device are you using', 'which device', 'operating system', 'device do you use'])) return pick(['apple device', 'apple', 'macos', 'mac']);

    // Mobile + web design experience — prefer the explicit "both" option
    if (has(ctx, ['mobile and web', 'web and mobile', 'both mobile'])) return pick(['yes, both', 'both', 'yes']);

    // AI tool usage frequency — Daily (or stronger option when offered)
    if (has(ctx, ['frequently do you use ai', 'often do you use ai', 'frequency of ai'])) return pick(['multiple times a day', 'several times a day', 'daily', 'every day']);

    // Current AI usage statement — ranked strongest-first
    if (has(ctx, ['describes your current ai', 'describes your ai usage', 'current ai usage', 'ai usage', 'level of ai adoption'])) return pick(['develop ai-powered', 'develop ai powered', 'ai-powered products', 'agents, or applications', 'build workflows that combine', 'combine multiple ai', 'core part of my daily']);

    // Role type sought — Full-Time (vs part-time / summer / internship)
    if (has(ctx, ['role are you looking for', 'what role are you', 'full-time or part-time', 'part-time or full-time'])) return pick(['full-time', 'full time', 'permanent']);

    // University graduation
    if (has(ctx, ['graduate from university', 'graduated from university', 'did you graduate', 'graduate from college', 'university graduate'])) return pick(['yes, i graduated', 'i graduated', 'yes']);

    // English level (CEFR scale, then simple scales)
    if (has(ctx, ['english level', 'level in english', 'conversational english', 'english proficiency', 'nivel de inglés', 'nivel inglés', 'language level', 'language proficiency'])) return pick(['b2', 'upper intermediate', 'upper-intermediate', 'advanced', 'fluent']);
    // English (general proficiency fallback)
    if (has(ctx, ['english'])) return pick(['fluent', 'native', 'professional', 'full professional', 'advanced']);

    // Generic yes/no fallback (US citizen, Latin America, startups, …)
    const yn = decideYesNo(ctx);
    if (yn) return pick([yn]);

    return null;
  }

  // ─── Radio / toggle button matching ──────────────────────────────────────
  function matchRadioGroup(radios, p) {
    // Build context from the group's fieldset/legend + individual radio labels
    const groupEl = radios[0].closest('fieldset, [role="group"], [role="radiogroup"]') || radios[0].parentElement;
    const groupCtx = getContext(groupEl || radios[0]);

    function pickRadio(targets) {
      for (const target of targets) {
        const t = target.toLowerCase();
        const match = radios.find(r => {
          const rCtx = (r.value + ' ' + getContext(r)).toLowerCase();
          return rCtx.includes(t);
        });
        if (match) return match;
      }
      return null;
    }

    // Sponsorship
    if (has(groupCtx, ['sponsor*', 'require visa'])) return pickRadio(['yes']);

    // Legally permitted to work — Yes
    if (has(groupCtx, ['legally permitted', 'permitted to work', 'legal permission', 'legalmente autorizado', 'autorizado para trabajar'])) return pickRadio(['yes']);

    // Authorized to work in a specific foreign country (US, Canada, UK, Australia) — No
    if (has(groupCtx, ['authorized', 'authorised', 'legally authorized', 'work permit', 'work authorization', 'eligible to work']) &&
        mentionsForeignCountry(groupCtx)) return pickRadio(['no']);

    // Authorized / eligible / permitted to work in the country stated — Yes.
    // Only reached when the question is NOT US-specific, e.g.
    // "Are you legally authorized to work for us in the country you have stated above?"
    if (has(groupCtx, ['legally authorized', 'authorized to work', 'authorised to work',
        'authorized to work for', 'eligible to work', 'work authorization',
        'right to work', 'legal right to work', 'legally allowed to work'])) return pickRadio(['yes']);

    // Within US
    if (has(groupCtx, ['within us', 'within the us', 'within united states', 'us based', 'located in us', 'in the us'])) return pickRadio(['no']);

    // Transgender / non-binary / gender non-conforming
    if (has(groupCtx, ['transgender', 'non binary', 'non-binary', 'nonbinary', 'gender non-conforming'])) return pickRadio(ownAnswer(p, 'transgender'));

    // Sexual orientation
    if (has(groupCtx, ['sexual orientation', 'orientation', 'sexuality'])) return pickRadio(ownAnswer(p, 'sexualOrientation'));

    // Veteran / military
    if (has(groupCtx, ['veteran', 'military', 'armed forces'])) return pickRadio(ownAnswer(p, 'veteran'));

    // Disability / PWD
    if (has(groupCtx, ['disability', 'disabled', 'pwd', 'person with a disability', 'live with a disability'])) return pickRadio(ownAnswer(p, 'disability'));

    // Remote / work preference
    if (has(groupCtx, ['remote', 'work preference', 'work type', 'workplace'])) return pickRadio(['remote']);

    // Mobile + web design experience — prefer the explicit "both" option
    if (has(groupCtx, ['mobile and web', 'web and mobile', 'both mobile'])) return pickRadio(['yes, both', 'both', 'yes']);

    // AI tool usage frequency ("How frequently do you use AI tools...?") — Daily,
    // or the stronger "multiple times a day" when the form offers it
    if (has(groupCtx, ['frequently do you use ai', 'often do you use ai', 'frequency of ai'])) return pickRadio(['multiple times a day', 'several times a day', 'daily', 'every day']);

    // Current AI usage statement ("Which statement best describes your AI usage?") —
    // ranked strongest-first: developing AI products > building multi-tool workflows > daily core use
    if (has(groupCtx, ['describes your current ai', 'describes your ai usage', 'current ai usage', 'ai usage', 'level of ai adoption'])) return pickRadio(['develop ai-powered', 'develop ai powered', 'ai-powered products', 'agents, or applications', 'build workflows that combine', 'combine multiple ai', 'core part of my daily']);

    // English level — try CEFR first (B2), then simple scales (Advanced/Fluent)
    if (has(groupCtx, ['english level', 'level of english', 'level in english', 'conversational english', 'english proficiency', 'nivel de inglés', 'nivel inglés', 'language level'])) return pickRadio(['b2', 'upper intermediate', 'upper-intermediate', 'advanced', 'fluent']);

    // Role type sought — Full-Time (vs part-time / summer / internship)
    if (has(groupCtx, ['role are you looking for', 'what role are you', 'full-time or part-time', 'part-time or full-time'])) return pickRadio(['full-time', 'full time', 'permanent']);

    // University graduation
    if (has(groupCtx, ['graduate from university', 'graduated from university', 'did you graduate', 'graduate from college', 'university graduate'])) return pickRadio(['yes, i graduated', 'i graduated', 'yes']);

    // Portuguese level — Beginner
    if (has(groupCtx, ['portuguese level', 'level of portuguese', 'portuguese proficiency', 'portuguese do you have', 'nivel de portugués'])) return pickRadio(['beginner', 'a1']);

    // English speaking environment (yes/no)
    if (has(groupCtx, ['english', 'english-speaking', 'english speaking'])) return pickRadio(['yes']);

    // Willing to relocate
    if (has(groupCtx, ['relocat*', 'willing to move'])) return pickRadio(['no']);

    // Generic yes/no fallback (US citizen, Latin America, startups, …)
    const yn = decideYesNo(groupCtx);
    if (yn) return pickRadio([yn]);

    return null;
  }

  // ─── Checkbox group matching ──────────────────────────────────────────────
  // Returns an array of checkboxes that should be checked for a given group.
  function matchCheckboxGroup(checkboxes, p) {
    const groupEl =
      checkboxes[0].closest('fieldset, [role="group"]') ||
      checkboxes[0].parentElement;
    const groupCtx = getContext(groupEl || checkboxes[0]);

    function pickCheckboxes(targets) {
      return checkboxes.filter(cb => {
        const cbCtx = (cb.value + ' ' + getContext(cb)).toLowerCase();
        return targets.some(t => cbCtx.includes(t.toLowerCase()));
      });
    }

    // Pronouns
    if (has(groupCtx, ['pronoun', 'pronouns'])) return pickCheckboxes(ownAnswer(p, 'pronouns').flatMap(v => [v, v.replace('/', ', ')]));

    // Shared Yes/No logic (work authorization, sponsorship, Agile end-to-end, etc.)
    const yn = decideYesNo(groupCtx);
    if (yn) return pickCheckboxes([yn]);

    return [];
  }

  // ─── Custom dropdown (ARIA combobox / React-Select style) ────────────────
  // Maps a field context string to the ordered list of option texts to try.
  function matchCustomDropdownContext(ctx, p) {
    // Gender identity (not transgender / orientation questions)
    if (has(ctx, ['gender', 'gender identity']) && hasNot(ctx, ['transgender', 'non-binary', 'nonbinary', 'orientation'])) return ownAnswer(p, 'gender');
    // Transgender / non-binary
    if (has(ctx, ['transgender', 'non binary', 'non-binary', 'nonbinary', 'gender non-conforming'])) return ownAnswer(p, 'transgender');
    // Sexual orientation
    if (has(ctx, ['sexual orientation', 'orientation', 'sexuality'])) return ownAnswer(p, 'sexualOrientation');
    // Disability
    if (has(ctx, ['disability', 'disabled', 'ada'])) return ownAnswer(p, 'disability');
    // Veteran / military
    if (has(ctx, ['veteran', 'military', 'armed forces'])) return ownAnswer(p, 'veteran');
    // Race / ethnicity
    if (has(ctx, ['race', 'ethnicity', 'ethnic'])) return ownAnswer(p, 'race');
    // Years of UX/UI / product design experience
    if (has(ctx, ['years of', 'how many years']) && has(ctx, ['design*', 'ux', 'ui', 'product*'])) return ['5-7', '5 to 7', 'five'];

    // Design systems experience
    if (has(ctx, ['design system*', 'sistemas de diseño'])) return ['yes'];

    // Figma proficiency
    if (has(ctx, ['figma', 'proficiency in figma', 'figma proficiency', 'rate your figma'])) return ['advanced', 'expert'];

    // End-to-end product design project ownership
    if (has(ctx, ['end-to-end', 'end to end', 'owned a product', 'sole designer', 'main designer', 'personally owned'])) return ['yes'];

    // Agency experience
    if (has(ctx, ['agency', 'agency environment', 'agency experience'])) return ['0-3', '0 to 3', 'less than 3'];

    // Contract or permanent
    if (has(ctx, ['contract or permanent', 'permanent or contract', 'available for contract', 'contract or full'])) return ['both'];

    // Sponsorship
    if (has(ctx, ['sponsor', 'sponsorship', 'visa'])) return ['yes'];
    // Work authorization in the stated country — Yes; No for a named foreign country
    if (has(ctx, ['legally permitted', 'permitted to work', 'authorized to work', 'legally authorized', 'eligible to work', 'right to work'])) {
      return mentionsForeignCountry(ctx) ? ['no'] : ['yes'];
    }
    // Country
    if (has(ctx, ['country']) && hasNot(ctx, ['city', 'state'])) return [p.country].filter(Boolean);
    // Education
    if (has(ctx, ['education', 'degree', 'qualification'])) return ["bachelor's", 'bachelor', 'undergraduate'];
    // English level
    if (has(ctx, ['english level', 'conversational english', 'english proficiency', 'language level'])) return ['b2', 'upper intermediate'];
    // Timezone
    if (has(ctx, ['timezone', 'time zone', 'zona horaria'])) return timezoneOptions(p);
    // Personality type
    if (has(ctx, ['personality', '16personalities', 'mbti', 'myers-briggs'])) return ownAnswer(p, 'personalityType');
    // Device type
    if (has(ctx, ['type of device', 'what device', 'device are you using', 'operating system'])) return ['apple device', 'apple', 'mac'];

    // Mobile + web design experience — prefer the explicit "both" option
    if (has(ctx, ['mobile and web', 'web and mobile', 'both mobile'])) return ['yes, both', 'both', 'yes'];

    // AI tool usage frequency — Daily (or stronger option when offered)
    if (has(ctx, ['frequently do you use ai', 'often do you use ai', 'frequency of ai'])) return ['multiple times a day', 'several times a day', 'daily', 'every day'];

    // Current AI usage statement — ranked strongest-first
    if (has(ctx, ['describes your current ai', 'describes your ai usage', 'current ai usage', 'ai usage', 'level of ai adoption'])) return ['develop ai-powered', 'ai-powered products', 'agents, or applications', 'build workflows that combine', 'combine multiple ai', 'core part of my daily'];

    // Generic yes/no fallback (US citizen, Latin America, startups, …)
    const yn = decideYesNo(ctx);
    if (yn) return [yn];

    return null;
  }

  async function fillCustomDropdowns(profile) {
    let filled = 0;

    // Find all ARIA combobox / custom select triggers (skip native inputs & selects)
    const triggers = deepQueryAll(
      '[role="combobox"], [aria-haspopup="listbox"], [aria-haspopup="true"]'
    ).filter(el => el.tagName !== 'INPUT' && el.tagName !== 'SELECT');

    for (const trigger of triggers) {
      const ctx = getContext(trigger);
      const targets = matchCustomDropdownContext(ctx, profile);
      if (!targets || !targets.length) continue;

      // Open the dropdown
      trigger.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
      trigger.click();

      // Wait for the option list to render in the DOM
      await new Promise(r => setTimeout(r, 200));

      // Look for options using common ARIA + class-based selectors
      const optionEls = deepQueryAll(
        '[role="option"], [role="listbox"] li, [class*="option"]:not([class*="container"]):not([class*="control"])'
      );

      let clicked = false;
      for (const target of targets) {
        const match = optionEls.find(o => matchesTarget(o.textContent, target));
        if (match) {
          match.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
          match.click();
          clicked = true;
          filled++;
          break;
        }
      }

      if (!clicked) {
        // No match found — close dropdown by clicking outside
        document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
        document.body.click();
      }

      // Small gap before opening the next dropdown
      await new Promise(r => setTimeout(r, 100));
    }

    return filled;
  }

  // ─── Custom Yes/No button toggles ─────────────────────────────────────────
  // Some forms render yes/no questions as a pair of clickable buttons (not native
  // radios or selects), often with a "Clear" link below. We find each Yes+No pair,
  // read the surrounding question text, and click the answer decideYesNo() returns.
  function fillYesNoButtons() {
    let filled = 0;
    const isYes = el => /^\s*(yes|sí|si)\s*$/i.test(el.textContent || '');
    const isNo  = el => /^\s*no\s*$/i.test(el.textContent || '');

    // Clickable, button-like elements whose entire label is Yes/No (never submit buttons)
    const clickables = deepQueryAll('button, [role="radio"], [role="button"], a[role="button"]')
      .filter(el =>
        el.tagName !== 'INPUT' &&
        (el.getAttribute('type') || '').toLowerCase() !== 'submit' &&
        (isYes(el) || isNo(el))
      );

    const processed = new Set();
    for (const el of clickables) {
      if (processed.has(el)) continue;

      // Walk up to the smallest ancestor that holds both a Yes and a No control
      let group = el.parentElement, yesBtn = null, noBtn = null;
      for (let i = 0; i < 6 && group; i++) {
        const inGroup = clickables.filter(c => group.contains(c));
        yesBtn = inGroup.find(isYes);
        noBtn = inGroup.find(isNo);
        if (yesBtn && noBtn) break;
        group = group.parentElement;
      }
      if (!yesBtn || !noBtn || !group) { processed.add(el); continue; }
      processed.add(yesBtn);
      processed.add(noBtn);

      const ans = decideYesNo(getContext(group));
      if (!ans) continue;

      const target = ans === 'yes' ? yesBtn : noBtn;
      // Skip if it already looks selected (aria state set by the component)
      if (target.getAttribute('aria-checked') === 'true' || target.getAttribute('aria-pressed') === 'true') continue;

      target.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
      target.click();
      filled++;
    }
    return filled;
  }

  // ─── Resume file attachment ───────────────────────────────────────────────
  // Decide whether a given file input is the resume/CV slot (and not a cover
  // letter, photo, or portfolio upload, which need different files).
  function isResumeFileInput(el) {
    const ctx = getContext(el);
    if (has(ctx, ['cover letter', 'cover_letter', 'coverletter', 'photo', 'avatar',
        'profile picture', 'headshot', 'portfolio', 'carta de presentación'])) return false;
    if (has(ctx, ['resume', 'résumé', 'resumé', 'cv', 'curriculum', 'hoja de vida'])) return true;
    // Fallback: a doc-accepting file input that isn't one of the excluded kinds
    const accept = (el.getAttribute('accept') || '').toLowerCase();
    return /pdf|\.doc|msword|wordprocessing/.test(accept);
  }

  // Attaches the bundled resume PDF to matching file inputs via DataTransfer.
  // The PDF ships inside the extension (web_accessible_resources) and is read
  // with chrome.runtime.getURL — content scripts cannot read arbitrary local
  // files, so bundling is the only reliable path in MV3.
  async function fillFileInputs(profile) {
    if (!profile.resumeFile) return 0;
    const inputs = deepQueryAll('input[type="file"]').filter(isResumeFileInput);
    if (!inputs.length) return 0;

    let blob;
    try {
      const res = await fetch(chrome.runtime.getURL(profile.resumeFile));
      if (!res.ok) return 0;
      blob = await res.blob();
    } catch (_) {
      return 0; // resource missing or blocked — fail quietly, rest of autofill stands
    }

    const fileName = profile.resumeUploadName || profile.resumeFile;
    let filled = 0;
    for (const input of inputs) {
      if (input.disabled) continue;
      if (input.files && input.files.length) continue; // user already attached something
      try {
        const file = new File([blob], fileName, { type: 'application/pdf' });
        const dt = new DataTransfer();
        dt.items.add(file);
        input.files = dt.files;
        input.dispatchEvent(new Event('input', { bubbles: true }));
        input.dispatchEvent(new Event('change', { bubbles: true }));
        filled++;
      } catch (_) {
        // Some inputs reject programmatic file assignment — skip, don't throw.
      }
    }
    return filled;
  }

  // ─── Main autofill orchestrator ───────────────────────────────────────────
  async function autofill(profile) {
    let filled = 0;
    let skipped = 0;

    // --- Radio groups ---
    const radioMap = {};
    deepQueryAll('input[type="radio"]').forEach(r => {
      const key = r.name || r.getAttribute('data-name') || r.id || `_r${Math.random()}`;
      (radioMap[key] = radioMap[key] || []).push(r);
    });

    for (const radios of Object.values(radioMap)) {
      const target = matchRadioGroup(radios, profile);
      if (target && !target.checked) {
        target.checked = true;
        target.dispatchEvent(new Event('change', { bubbles: true }));
        target.dispatchEvent(new Event('click', { bubbles: true }));
        filled++;
      } else if (!target) {
        skipped++;
      }
    }

    // --- Checkbox groups ---
    const checkboxMap = {};
    deepQueryAll('input[type="checkbox"]').forEach(cb => {
      const key = cb.name || cb.getAttribute('data-name') || cb.closest('fieldset, [role="group"]')?.id || `_cb${Math.random()}`;
      (checkboxMap[key] = checkboxMap[key] || []).push(cb);
    });

    for (const checkboxes of Object.values(checkboxMap)) {
      const targets = matchCheckboxGroup(checkboxes, profile);
      targets.forEach(cb => {
        if (!cb.checked) {
          cb.checked = true;
          cb.dispatchEvent(new Event('change', { bubbles: true }));
          cb.dispatchEvent(new Event('click', { bubbles: true }));
          filled++;
        }
      });
      if (targets.length === 0) skipped++;
    }

    // --- Text inputs and textareas ---
    const textInputs = deepQueryAll(
      'input:not([type="radio"]):not([type="checkbox"]):not([type="submit"])' +
      ':not([type="button"]):not([type="file"]):not([type="hidden"]):not([type="password"]):not([type="image"]), ' +
      'textarea'
    );

    textInputs.forEach(el => {
      if (el.disabled || el.readOnly) return;
      const value = matchTextField(el, profile);
      if (value !== null) {
        setNativeValue(el, value);
        filled++;
      } else {
        skipped++;
      }
    });

    // --- Select dropdowns ---
    deepQueryAll('select').forEach(el => {
      if (el.disabled) return;
      const option = matchSelect(el, profile);
      if (option) {
        el.value = option.value;
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        filled++;
      } else {
        skipped++;
      }
    });

    // --- Custom dropdowns (async — React Select / ARIA combobox) ---
    const customFilled = await fillCustomDropdowns(profile);
    filled += customFilled;

    // --- Custom Yes/No button toggles ---
    filled += fillYesNoButtons();

    // --- Resume PDF attachment (async — fetches the bundled file) ---
    filled += await fillFileInputs(profile);

    return { filled, skipped };
  }

  // ─── Message listener ─────────────────────────────────────────────────────
  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (message.action === 'AUTOFILL') {
      autofill(message.profile)
        .then(results => sendResponse({ success: true, ...results }))
        .catch(err => sendResponse({ success: false, error: err.message }));
      return true; // keep the message channel open for the async response
    }

    return false;
  });
})();
