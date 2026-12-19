const storageKey = 'happychair.appearance';
const deviceTheme = window.matchMedia('(prefers-color-scheme: dark)');
const root = document.documentElement;

function normalize(value) {
  return value === 'light' || value === 'dark' ? value : 'device';
}

let appearance = 'device';
try {
  appearance = normalize(window.localStorage.getItem(storageKey));
} catch {
  // The appearance control also works when browser storage is unavailable.
}

function renderTheme() {
  root.dataset.hcAppearance = appearance;
  root.dataset.hcTheme = appearance === 'device'
    ? (deviceTheme.matches ? 'dark' : 'light')
    : appearance;
  for (const select of document.querySelectorAll('select[data-hc-appearance]')) {
    select.value = appearance;
  }
}

renderTheme();
deviceTheme.addEventListener('change', renderTheme);
document.addEventListener('DOMContentLoaded', renderTheme);

document.addEventListener('change', (event) => {
  const control = event.target;
  if (!(control instanceof HTMLSelectElement) || !control.matches('[data-hc-appearance]')) return;

  appearance = normalize(control.value);
  try {
    window.localStorage.setItem(storageKey, appearance);
  } catch {
    // Keep the current selection available for this page.
  }
  renderTheme();
});

window.addEventListener('storage', (event) => {
  if (event.key !== storageKey && event.key !== null) return;
  appearance = normalize(event.newValue);
  renderTheme();
});
