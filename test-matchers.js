// Autofill matcher test harness — loads the real content.js into jsdom,
// dispatches the AUTOFILL message, and asserts what each field received.
// Run: npm i --no-save jsdom && node test-matchers.js
const { JSDOM } = require('jsdom');
const fs = require('fs');
const path = require('path');

const CONTENT = path.join(__dirname, 'content.js');
// Falls back to profile.example.json so the suite runs on a fresh clone,
// before you've created your own private profile.json.
const PROFILE = fs.existsSync(path.join(__dirname, 'profile.json'))
  ? path.join(__dirname, 'profile.json')
  : path.join(__dirname, 'profile.example.json');

const src = fs.readFileSync(CONTENT, 'utf8');
const profile = JSON.parse(fs.readFileSync(PROFILE, 'utf8'));

async function runCase(html, override) {
  const dom = new JSDOM(`<!doctype html><html><body>${html}</body></html>`, {
    runScripts: 'outside-only',
    url: 'https://jobs.example.com/apply',
  });
  const w = dom.window;
  let listener = null;
  w.chrome = {
    runtime: {
      onMessage: { addListener: fn => { listener = fn; } },
      getURL: p => 'https://extension.invalid/' + p,
    },
  };
  if (!w.CSS || !w.CSS.escape) {
    w.CSS = { escape: s => String(s).replace(/[^a-zA-Z0-9_ -￿-]/g, c => '\\' + c) };
  }
  w.eval(src);
  const activeProfile = override ? { ...profile, ...override } : profile;
  await new Promise((resolve, reject) => {
    listener({ action: 'AUTOFILL', profile: activeProfile }, null, res => {
      if (!res.success) reject(new Error(res.error));
      else resolve(res);
    });
  });
  return dom;
}

// Each case: { name, html, expect: [ [selector, prop, expected] ] }
// prop: 'value' (inputs/selects/textareas) or 'checked' (radios)
const cases = [

  // ── Reported bug + bleed regressions ─────────────────────────────────────
  {
    name: 'REPORTED BUG: desired hourly compensation, unlabeled flat form with portfolio question above',
    html: `
      <div class="application-form">
        <div class="q-label"><span>Portfolio / Website URL *</span></div>
        <div class="q-input"><input id="pf" type="text"></div>
        <div class="q-label"><span>What is your desired hourly compensation in USD as a contractor? *</span></div>
        <div class="q-input"><input id="rate" type="text"></div>
      </div>`,
    expect: [
      ['#rate', 'value', profile.hourlyRateUSD],
      ['#pf', 'value', profile.portfolio],
    ],
  },
  {
    name: 'BLEED VARIANT: expected monthly compensation, unlabeled flat form with portfolio question above',
    html: `
      <div class="application-form">
        <div class="q-label"><span>Portfolio / Website URL *</span></div>
        <div class="q-input"><input id="pf" type="text"></div>
        <div class="q-label"><span>What is your expected monthly compensation in USD? *</span></div>
        <div class="q-input"><input id="comp" type="text"></div>
      </div>`,
    expect: [
      ['#comp', 'value', profile.salaryMonthlyUSD],
      ['#pf', 'value', profile.portfolio],
    ],
  },
  {
    name: 'Properly labeled portfolio + salary side by side (no cross-fill)',
    html: `
      <div>
        <div><label for="pf">Portfolio</label><input id="pf" type="text"></div>
        <div><label for="sal">Expected monthly salary in USD</label><input id="sal" type="text"></div>
      </div>`,
    expect: [
      ['#pf', 'value', profile.portfolio],
      ['#sal', 'value', profile.salaryMonthlyUSD],
    ],
  },
  {
    name: '"web products" question must NOT be hijacked by the website matcher',
    html: `<div><label for="mw">Do you have hands-on experience designing for both mobile and web products?</label>
           <input id="mw" type="text"></div>`,
    expect: [['#mw', 'value', profile.mobileWebExperience]],
  },

  // ── New Q&A from this session ─────────────────────────────────────────────
  {
    name: 'Mobile + web experience as a <select> → "Yes, both"',
    html: `
      <div><label for="mw">Do you have hands-on experience designing for both mobile and web products?</label>
      <select id="mw">
        <option value="">Select...</option>
        <option value="m">Yes, only mobile</option>
        <option value="w">Yes, only web</option>
        <option value="both">Yes, both</option>
        <option value="no">No</option>
      </select></div>`,
    expect: [['#mw', 'value', 'both']],
  },
  {
    name: 'Mobile + web experience as yes/no radios → Yes',
    html: `
      <fieldset>
        <legend>Do you have hands-on experience designing for both mobile and web products?</legend>
        <label><input type="radio" name="mw" value="yes" id="mw-yes">Yes</label>
        <label><input type="radio" name="mw" value="no" id="mw-no">No</label>
      </fieldset>`,
    expect: [['#mw-yes', 'checked', true], ['#mw-no', 'checked', false]],
  },
  {
    name: 'How soon can you start (in days), number input → 14',
    html: `<div><label for="d">How soon can you start the work? (in days)</label><input id="d" type="number"></div>`,
    expect: [['#d', 'value', profile.noticePeriodDays]],
  },
  {
    name: 'Hours per week, number input → hoursPerWeek',
    html: `<div><label for="h">How many hours per week are you available to work?</label><input id="h" type="number"></div>`,
    expect: [['#h', 'value', profile.hoursPerWeek]],
  },
  {
    name: 'Expected hourly rate in USD → hourlyRateUSD',
    html: `<div><label for="r">What is your expected hourly rate in USD?</label><input id="r" type="text"></div>`,
    expect: [['#r', 'value', profile.hourlyRateUSD]],
  },
  {
    name: 'Expected hourly compensation (labeled, exact reported wording) → hourlyRateUSD',
    html: `<div><label for="r">What is your desired hourly compensation in USD as a contractor?</label><input id="r" type="text"></div>`,
    expect: [['#r', 'value', profile.hourlyRateUSD]],
  },
  {
    name: 'Initial full-time 3 months contract, textarea → Yes',
    html: `<div><label for="c">Are you available for an initial full-time (8h per day) 3 months contract?</label><textarea id="c"></textarea></div>`,
    expect: [['#c', 'value', profile.availableFullTimeContract]],
  },
  {
    name: 'AI usage frequency radios → Daily',
    html: `
      <fieldset>
        <legend>How frequently do you use AI tools in your professional work?</legend>
        <label><input type="radio" name="f" value="daily" id="f-daily">Daily</label>
        <label><input type="radio" name="f" value="week" id="f-week">A few times per week</label>
        <label><input type="radio" name="f" value="month" id="f-month">A few times per month</label>
        <label><input type="radio" name="f" value="rarely" id="f-rare">Rarely</label>
        <label><input type="radio" name="f" value="never" id="f-never">Never</label>
      </fieldset>`,
    expect: [['#f-daily', 'checked', true], ['#f-week', 'checked', false], ['#f-never', 'checked', false]],
  },
  {
    name: 'AI usage statement radios → "I develop AI-powered products..."',
    html: `
      <fieldset>
        <legend>Which statement best describes your current AI usage?</legend>
        <label><input type="radio" name="u" value="1" id="u1">I occasionally ask AI simple questions.</label>
        <label><input type="radio" name="u" value="2" id="u2">I regularly use AI to improve productivity.</label>
        <label><input type="radio" name="u" value="3" id="u3">I use AI as a core part of my daily workflow.</label>
        <label><input type="radio" name="u" value="4" id="u4">I build workflows that combine multiple AI tools.</label>
        <label><input type="radio" name="u" value="5" id="u5">I develop AI-powered products, agents, or applications.</label>
      </fieldset>`,
    expect: [['#u5', 'checked', true], ['#u1', 'checked', false], ['#u3', 'checked', false]],
  },
  {
    name: 'AI usage statement radios WITHOUT the develop option → falls back to next strongest',
    html: `
      <fieldset>
        <legend>Which statement best describes your current AI usage?</legend>
        <label><input type="radio" name="u" value="1" id="u1">I occasionally ask AI simple questions.</label>
        <label><input type="radio" name="u" value="2" id="u2">I use AI as a core part of my daily workflow.</label>
        <label><input type="radio" name="u" value="3" id="u3">I build workflows that combine multiple AI tools.</label>
      </fieldset>`,
    expect: [['#u3', 'checked', true], ['#u1', 'checked', false]],
  },
  {
    name: 'AI frequency as <select> → Daily',
    html: `
      <div><label for="f">How often do you use AI tools at work?</label>
      <select id="f">
        <option value="">Choose</option>
        <option value="daily">Daily</option>
        <option value="weekly">A few times per week</option>
        <option value="never">Never</option>
      </select></div>`,
    expect: [['#f', 'value', 'daily']],
  },

  // ── Word-boundary regressions (substring false-positives) ────────────────
  {
    name: 'REPORTED BUG 2: VendueTech "what excites you about our mission" must stay empty',
    html: `<div><label for="v">Given that VendueTech is on a mission to transforming real estate tech through data insights and accessible public property opportunities, what specifically excites you about our mission and the opportunity to contribute to a company at this early stage of growth? *</label>
           <input id="v" type="text"></div>`,
    expect: [['#v', 'value', '']],
  },
  {
    name: '"real estate" question must not trigger the state/province matcher',
    html: `<div><label for="re">Do you have experience designing real estate products?</label><input id="re" type="text"></div>`,
    expect: [['#re', 'value', '']],
  },
  {
    name: '"Which statement describes your AI usage" as text input must not fill province',
    html: `<div><label for="st">Which statement best describes your current AI usage?</label><input id="st" type="text"></div>`,
    expect: [['#st', 'value', '']],
  },
  {
    name: 'Real state/province question still fills the profile province',
    html: `<div><label for="pr">State / Province</label><input id="pr" type="text"></div>`,
    expect: [['#pr', 'value', profile.province]],
  },
  {
    name: '"capacity" question must not trigger the city matcher',
    html: `<div><label for="cap">What is your current work capacity?</label><input id="cap" type="text"></div>`,
    expect: [['#cap', 'value', '']],
  },
  {
    name: 'City label still fills the profile city',
    html: `<div><label for="ci">City</label><input id="ci" type="text"></div>`,
    expect: [['#ci', 'value', profile.city]],
  },

  // ── Stem matching (plurals/derivatives that boundaries must not break) ────
  {
    name: 'Component libraries (plural) → pendingComponentLibraries',
    html: `<div><label for="cl">What component libraries do you enjoy working with?</label><textarea id="cl"></textarea></div>`,
    expect: [['#cl', 'value', profile.pendingComponentLibraries]],
  },
  {
    name: 'Illustrations (plural) → N/A',
    html: `<div><label for="il">Do you create illustrations?</label><input id="il" type="text"></div>`,
    expect: [['#il', 'value', profile.illustrationsAnswer]],
  },
  {
    name: 'Involve developers (plural) → pendingInvolveDevelopers',
    html: `<div><label for="dev">At what stage do you prefer to involve developers in your process?</label><textarea id="dev"></textarea></div>`,
    expect: [['#dev', 'value', profile.pendingInvolveDevelopers]],
  },
  {
    name: 'Early-stage startups (plural) radios → Yes',
    html: `
      <fieldset>
        <legend>Have you worked at early-stage startups?</legend>
        <label><input type="radio" name="su" value="yes" id="su-y">Yes</label>
        <label><input type="radio" name="su" value="no" id="su-n">No</label>
      </fieldset>`,
    expect: [['#su-y', 'checked', true]],
  },
  {
    name: 'Built or maintained a design system radios → Yes',
    html: `
      <fieldset>
        <legend>Have you built or maintained a design system?</legend>
        <label><input type="radio" name="ds" value="yes" id="ds-y">Yes</label>
        <label><input type="radio" name="ds" value="no" id="ds-n">No</label>
      </fieldset>`,
    expect: [['#ds-y', 'checked', true]],
  },
  {
    name: 'Nationality select → profile country',
    profileOverride: { country: 'Austria' },
    html: `<div><label for="na">Nationality</label>
      <select id="na"><option value="">Select</option><option value="br">Brazilian</option><option value="at">Austrian (Austria)</option><option value="us">American</option></select></div>`,
    expect: [['#na', 'value', 'at']],
  },
  {
    name: 'Tools proficiency (plural tools) → toolsProficient',
    html: `<div><label for="tp">Which design tools are you proficient in?</label><input id="tp" type="text"></div>`,
    expect: [['#tp', 'value', profile.toolsProficient]],
  },

  // ── Ashby structure (question = <label> child of fieldset, no for=) ──────
  {
    name: 'ASHBY: "What is your level in English" radios → Fluent/Native',
    html: `
      <fieldset class="_fieldEntry">
        <label class="_heading">What is your level in English</label>
        <div class="_option"><span><span></span><input type="radio" id="en-0" name="q-en"></span><label for="en-0">Beginner</label></div>
        <div class="_option"><span><span></span><input type="radio" id="en-1" name="q-en"></span><label for="en-1">Intermediate</label></div>
        <div class="_option"><span><span></span><input type="radio" id="en-2" name="q-en"></span><label for="en-2">Fluent/Native</label></div>
      </fieldset>`,
    expect: [['#en-2', 'checked', true], ['#en-0', 'checked', false], ['#en-1', 'checked', false]],
  },
  {
    name: 'ASHBY: "What role are you looking for?" radios → Full-Time',
    html: `
      <fieldset class="_fieldEntry">
        <label class="_heading">What role are you looking for?</label>
        <div class="_option"><span><input type="radio" id="ro-0" name="q-ro"></span><label for="ro-0">Part-Time/Summer Job</label></div>
        <div class="_option"><span><input type="radio" id="ro-1" name="q-ro"></span><label for="ro-1">Full-Time</label></div>
      </fieldset>`,
    expect: [['#ro-1', 'checked', true], ['#ro-0', 'checked', false]],
  },
  {
    name: 'ASHBY: "Did you graduate from University" radios → Yes, I graduated',
    html: `
      <fieldset class="_fieldEntry">
        <label class="_heading">Did you graduate from University </label>
        <div class="_option"><span><input type="radio" id="gr-0" name="q-gr"></span><label for="gr-0">Yes, I graduated </label></div>
        <div class="_option"><span><input type="radio" id="gr-1" name="q-gr"></span><label for="gr-1">No, I never went to University </label></div>
        <div class="_option"><span><input type="radio" id="gr-2" name="q-gr"></span><label for="gr-2">No, I am still studying </label></div>
      </fieldset>`,
    expect: [['#gr-0', 'checked', true], ['#gr-1', 'checked', false], ['#gr-2', 'checked', false]],
  },
  {
    name: 'ASHBY: minimum salary in British £ per month (number input) → salaryMonthlyGBP',
    html: `<div><label for="gbp">What is the minimum salary that you would accept in British £ ONLY and per month?</label>
           <input id="gbp" type="number" placeholder="Type here..."></div>`,
    expect: [['#gbp', 'value', profile.salaryMonthlyGBP]],
  },
  {
    name: 'ASHBY: subjective personality question stays unanswered',
    html: `
      <fieldset class="_fieldEntry">
        <label class="_heading">When you are confronted with difficulties in life, how do you approach the situation?</label>
        <div class="_option"><span><input type="radio" id="di-0" name="q-di"></span><label for="di-0">I take some time to think then start finding the solutions</label></div>
        <div class="_option"><span><input type="radio" id="di-1" name="q-di"></span><label for="di-1">I take some time off to relax</label></div>
        <div class="_option"><span><input type="radio" id="di-2" name="q-di"></span><label for="di-2">I test different solutions and see which one works</label></div>
      </fieldset>`,
    expect: [['#di-0', 'checked', false], ['#di-1', 'checked', false], ['#di-2', 'checked', false]],
  },

  // ── Social/code profile URLs must NOT all get the portfolio ──────────────
  {
    name: 'REPORTED BUG 3: Twitter/GitHub URL empty, Portfolio/Other website → portfolio',
    html: `
      <form>
        <div><label for="tw">Twitter URL</label><input id="tw" type="text"></div>
        <div><label for="gh">GitHub URL</label><input id="gh" type="text"></div>
        <div><label for="pf">Portfolio URL</label><input id="pf" type="text"></div>
        <div><label for="ow">Other website</label><input id="ow" type="text"></div>
      </form>`,
    expect: [
      ['#tw', 'value', ''],
      ['#gh', 'value', ''],
      ['#pf', 'value', profile.portfolio],
      ['#ow', 'value', profile.portfolio],
    ],
  },
  {
    name: 'GitHub URL fills when a handle is set',
    html: `<div><label for="gh">GitHub URL</label><input id="gh" type="text"></div>`,
    profileOverride: { github: 'https://github.com/octocat' },
    expect: [['#gh', 'value', 'https://github.com/octocat']],
  },
  {
    name: 'Dribbble / Behance blank → skipped, not portfolio',
    html: `
      <form>
        <div><label for="dr">Dribbble</label><input id="dr" type="text"></div>
        <div><label for="be">Behance profile</label><input id="be" type="text"></div>
      </form>`,
    expect: [['#dr', 'value', ''], ['#be', 'value', '']],
  },
  {
    name: 'Plain "Website" and "Personal URL" still get the portfolio',
    html: `
      <form>
        <div><label for="w1">Website</label><input id="w1" type="text"></div>
        <div><label for="w2">Personal URL</label><input id="w2" type="text"></div>
      </form>`,
    expect: [['#w1', 'value', profile.portfolio], ['#w2', 'value', profile.portfolio]],
  },
  {
    name: 'LinkedIn still fills (not swallowed by social block)',
    html: `<div><label for="li">LinkedIn URL</label><input id="li" type="text"></div>`,
    expect: [['#li', 'value', profile.linkedin]],
  },

  // ── Core field sanity (must not regress) ─────────────────────────────────
  {
    name: 'Identity + links block',
    html: `
      <form>
        <div><label for="fn">First name</label><input id="fn" type="text"></div>
        <div><label for="ln">Last name</label><input id="ln" type="text"></div>
        <div><label for="em">Email</label><input id="em" type="email"></div>
        <div><label for="ph">Phone number</label><input id="ph" type="tel"></div>
        <div><label for="li">LinkedIn profile</label><input id="li" type="text"></div>
        <div><label for="pw">Personal website</label><input id="pw" type="text"></div>
      </form>`,
    expect: [
      ['#fn', 'value', profile.firstName],
      ['#ln', 'value', profile.lastName],
      ['#em', 'value', profile.email],
      ['#ph', 'value', profile.phone],
      ['#li', 'value', profile.linkedin],
      ['#pw', 'value', profile.portfolio],
    ],
  },
  {
    name: 'Salary family: yearly / monthly / COP / notice period',
    html: `
      <form>
        <div><label for="sy">What is your expected annual salary in USD?</label><input id="sy" type="text"></div>
        <div><label for="sm">Expected salary per month (USD)</label><input id="sm" type="text"></div>
        <div><label for="sc">Current gross salary in Colombian Pesos</label><input id="sc" type="text"></div>
        <div><label for="np">What is your notice period?</label><input id="np" type="text"></div>
      </form>`,
    expect: [
      ['#sy', 'value', profile.salaryYearlyUSD],
      ['#sm', 'value', profile.salaryMonthlyUSD],
      ['#sc', 'value', profile.salaryMonthlyCOP],
      ['#np', 'value', profile.noticePeriod],
    ],
  },
  {
    name: 'Salary as a number input (previously skipped by the type guard)',
    html: `<div><label for="s">Expected monthly salary in USD</label><input id="s" type="number"></div>`,
    expect: [['#s', 'value', profile.salaryMonthlyUSD]],
  },
  {
    name: 'Years of experience, number input → yearsExperience',
    html: `<div><label for="y">How many years of experience do you have in Product Design?</label><input id="y" type="number"></div>`,
    expect: [['#y', 'value', profile.yearsExperience]],
  },
  {
    name: 'Selects: country / education / English level',
    profileOverride: { country: 'Portugal' },
    html: `
      <form>
        <div><label for="co">Country</label>
        <select id="co"><option value="">Select</option><option value="br">Brazil</option><option value="pt">Portugal</option><option value="mx">Mexico</option></select></div>
        <div><label for="ed">Highest education level</label>
        <select id="ed"><option value="">Select</option><option value="hs">High school</option><option value="ba">Bachelor's degree</option><option value="ma">Master's degree</option></select></div>
        <div><label for="en">English level</label>
        <select id="en"><option value="">Select</option><option value="a2">A2</option><option value="b2">B2 (Upper Intermediate)</option><option value="c1">C1</option></select></div>
      </form>`,
    expect: [
      ['#co', 'value', 'pt'],
      ['#ed', 'value', 'ba'],
      ['#en', 'value', 'b2'],
    ],
  },
  {
    name: 'Timezone free text',
    html: `<div><label for="tz">What timezone are you in?</label><input id="tz" type="text"></div>`,
    expect: [['#tz', 'value', profile.timezone]],
  },
  {
    name: 'Sponsorship radios → Yes',
    html: `
      <fieldset>
        <legend>Will you require visa sponsorship?</legend>
        <label><input type="radio" name="sp" value="yes" id="sp-y">Yes</label>
        <label><input type="radio" name="sp" value="no" id="sp-n">No</label>
      </fieldset>`,
    expect: [['#sp-y', 'checked', true], ['#sp-n', 'checked', false]],
  },
  {
    name: 'Remote work preference radios → Remote',
    html: `
      <fieldset>
        <legend>What is your work preference?</legend>
        <label><input type="radio" name="wp" value="onsite" id="wp-o">On-site</label>
        <label><input type="radio" name="wp" value="hybrid" id="wp-h">Hybrid</label>
        <label><input type="radio" name="wp" value="remote" id="wp-r">Remote</label>
      </fieldset>`,
    expect: [['#wp-r', 'checked', true], ['#wp-o', 'checked', false]],
  },

  // ── Personal answers come from the profile, never from the code ──────────
  {
    name: 'Gender uses the profile value (Male does not match Female)',
    profileOverride: { gender: 'Male' },
    html: `<div><label for="q">Gender</label><select id="q"><option value="">Select</option><option value="f">Female</option><option value="m">Male</option><option value="x">I do not want to answer</option></select></div>`,
    expect: [['#q', 'value', 'm']],
  },
  {
    name: 'Gender blank → skipped',
    profileOverride: { gender: '' },
    html: `<div><label for="q">Gender</label><select id="q"><option value="">Select</option><option value="f">Female</option><option value="m">Male</option><option value="x">I do not want to answer</option></select></div>`,
    expect: [['#q', 'value', '']],
  },
  {
    name: 'Gender "Prefer not to say" → the decline option',
    profileOverride: { gender: 'Prefer not to say' },
    html: `<div><label for="q">Gender</label><select id="q"><option value="">Select</option><option value="f">Female</option><option value="m">Male</option><option value="x">I do not want to answer</option></select></div>`,
    expect: [['#q', 'value', 'x']],
  },
  {
    name: 'Disability No → not the decline option',
    profileOverride: { disability: 'No' },
    html: `<div><label for="q">Do you have a disability?</label><select id="q"><option value="">Select</option><option value="x">I do not want to answer</option><option value="y">Yes, I have a disability</option><option value="n">No, I do not have a disability</option></select></div>`,
    expect: [['#q', 'value', 'n']],
  },
  {
    name: 'Timezone select uses the profile offset',
    profileOverride: { timezone: 'Europe (UTC+1, Madrid)' },
    html: `<div><label for="q">Timezone</label><select id="q"><option value="">Select</option><option value="a">UTC -8</option><option value="b">UTC +1</option></select></div>`,
    expect: [['#q', 'value', 'b']],
  },
  {
    name: 'Salary range select uses the profile number',
    profileOverride: { salaryMonthlyUSD: '6000', salaryYearlyUSD: '72000' },
    html: `<div><label for="q">Expected salary</label><select id="q"><option value="">Select</option><option value="a">10,000 to 20,000</option><option value="b">72,000 to 80,000</option></select></div>`,
    expect: [['#q', 'value', 'b']],
  },
];

(async () => {
  let pass = 0, fail = 0;
  for (const c of cases) {
    let results = [];
    try {
      const dom = await runCase(c.html, c.profileOverride);
      for (const [sel, prop, expected] of c.expect) {
        const el = dom.window.document.querySelector(sel);
        const got = el ? el[prop] : '<element not found>';
        const ok = got === expected;
        results.push({ sel, ok, expected, got });
      }
    } catch (e) {
      results.push({ sel: '(run)', ok: false, expected: 'no error', got: e.message });
    }
    const allOk = results.every(r => r.ok);
    allOk ? pass++ : fail++;
    console.log(`${allOk ? 'PASS' : 'FAIL'}  ${c.name}`);
    results.filter(r => !r.ok).forEach(r =>
      console.log(`      ${r.sel}: expected ${JSON.stringify(r.expected)}, got ${JSON.stringify(r.got)}`));
  }
  console.log(`\n${pass} passed, ${fail} failed, ${cases.length} total`);
  process.exit(fail ? 1 : 0);
})();
