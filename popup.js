// popup.js — loaded by popup.html
'use strict';

const COPY_FIELDS = [
  { label: 'Full name',   key: 'fullName' },
  { label: 'Email',       key: 'email' },
  { label: 'Phone',       key: 'phone' },
  { label: 'Location',    key: 'location' },
  { label: 'LinkedIn',    key: 'linkedin' },
  { label: 'Portfolio',   key: 'portfolio' },
  { label: 'Salary/mo',  key: 'salaryMonthlyUSD' },
];

let profileData = null;

async function loadProfile() {
  const url = chrome.runtime.getURL('profile.json');
  const res = await fetch(url);
  return res.json();
}

function showStatus(type, html) {
  const el = document.getElementById('status');
  el.className = `status ${type}`;
  el.innerHTML = html;
  el.style.display = 'block';
}

function renderCopyFields(profile) {
  const container = document.getElementById('copyFields');
  container.innerHTML = '';

  COPY_FIELDS.forEach(({ label, key }) => {
    const value = profile[key] || '';
    const row = document.createElement('div');
    row.className = 'copy-row';
    row.innerHTML = `
      <span class="copy-label">${label}</span>
      <input class="copy-value" type="text" readonly value="${escapeAttr(value)}" title="${escapeAttr(value)}">
      <button class="copy-btn" data-value="${escapeAttr(value)}">Copy</button>
    `;
    container.appendChild(row);
  });

  container.querySelectorAll('.copy-btn').forEach(btn => {
    btn.addEventListener('click', async () => {
      const val = btn.dataset.value;
      try {
        await navigator.clipboard.writeText(val);
        const orig = btn.textContent;
        btn.textContent = 'Copied!';
        btn.style.color = '#4ade80';
        setTimeout(() => {
          btn.textContent = orig;
          btn.style.color = '';
        }, 1500);
      } catch {
        // Clipboard API not available — select the input instead
        const input = btn.previousElementSibling;
        input.select();
      }
    });
  });
}

function escapeAttr(str) {
  return String(str).replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

async function runAutofill() {
  const btn = document.getElementById('fillBtn');
  btn.disabled = true;
  btn.textContent = 'Filling…';

  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });

    if (!tab?.id) {
      showStatus('error', 'No active tab found.');
      return;
    }

    // First try injecting the content script in case the page was open before the
    // extension installed. allFrames covers forms rendered inside iframes
    // (e.g. SmartRecruiters' oneclick-ui embeds the application in an iframe).
    try {
      await chrome.scripting.executeScript({
        target: { tabId: tab.id, allFrames: true },
        files: ['content.js'],
      });
    } catch {
      // Already injected or not permitted — that's fine, continue
    }

    // The form may live in any frame, so message every frame and aggregate.
    // A plain tabs.sendMessage callback only captures one frame's reply — often
    // the empty top frame — which would falsely report "no fields found".
    let frames;
    try {
      frames = await chrome.webNavigation.getAllFrames({ tabId: tab.id });
    } catch {
      frames = null;
    }
    const frameIds = frames && frames.length
      ? frames.map(f => f.frameId)
      : [undefined]; // fall back to default frame addressing

    const responses = await Promise.all(frameIds.map(frameId =>
      new Promise(resolve => {
        const options = frameId === undefined ? {} : { frameId };
        chrome.tabs.sendMessage(tab.id, { action: 'AUTOFILL', profile: profileData }, options, res => {
          // Ignore frames with no content script (chrome://, cross-origin sandbox, etc.)
          if (chrome.runtime.lastError) resolve(null);
          else resolve(res);
        });
      })
    ));

    const reached = responses.filter(r => r && r.success);
    if (reached.length === 0) {
      showStatus('error', 'Error: could not reach the page. Try reloading it.');
      return;
    }

    const filled = reached.reduce((sum, r) => sum + r.filled, 0);
    const skipped = reached.reduce((sum, r) => sum + r.skipped, 0);

    if (filled === 0) {
      showStatus('warn', 'No compatible fields found on this page.');
    } else {
      showStatus('success', `Filled <strong>${filled}</strong> field${filled !== 1 ? 's' : ''}. (${skipped} skipped)`);
    }
  } catch (err) {
    if (err.message.includes('Cannot access') || err.message.includes('chrome://')) {
      showStatus('error', 'Cannot run on this page (browser internal page).');
    } else {
      showStatus('error', `Failed: ${err.message}<br>Try reloading the page.`);
    }
  } finally {
    btn.disabled = false;
    btn.textContent = 'Autofill this page';
  }
}

document.addEventListener('DOMContentLoaded', async () => {
  try {
    profileData = await loadProfile();
    renderCopyFields(profileData);
  } catch (err) {
    showStatus('error', 'Could not load profile.json.');
    document.getElementById('fillBtn').disabled = true;
    return;
  }

  document.getElementById('fillBtn').addEventListener('click', runAutofill);
});
