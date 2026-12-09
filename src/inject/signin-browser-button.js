// Injected by SoundCloud Desktop into SoundCloud's sign-in page (secure.soundcloud.com/web-auth),
// which is shown in an iframe in the main window. Adds a "Continue with Google in browser" button
// right below SoundCloud's own "Continue with Google". A click calls window.__scDesktopNotify,
// which resolves a promise main.js is awaiting in this frame, and the app starts
// "Sign in with Browser". Returns true the first time it runs in a document, false after.
(() => {
  if (window.__scDesktopBrowserButton) return false;
  window.__scDesktopBrowserButton = true;
  const BUTTON_ATTR = 'data-sc-desktop-browser-login';

  const ICON_SVG =
    '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" ' +
    'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    '<circle cx="12" cy="12" r="10"></circle><path d="M2 12h20"></path>' +
    '<path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"></path></svg>';

  function makeButton(googleBtn) {
    const wrapper = document.createElement('div');
    wrapper.setAttribute(BUTTON_ATTR, 'wrapper');

    const btn = document.createElement('button');
    btn.type = 'button';
    // Reuse SoundCloud's own button classes so it looks native in both themes
    btn.className = googleBtn.className;
    btn.setAttribute(BUTTON_ATTR, 'button');
    btn.title = 'Google blocks sign-in inside desktop apps. Sign in on soundcloud.com in your web browser instead, then send the session to the app.';

    const label = document.createElement('span');
    label.className = 'wl-button__label';
    const icon = document.createElement('span');
    icon.className = 'wl-button__start-icon';
    icon.setAttribute('aria-hidden', 'true');
    icon.innerHTML = ICON_SVG;
    const text = document.createElement('span');
    text.className = 'wl-button__text';
    text.textContent = 'Continue with Google in browser';
    label.append(icon, text);
    btn.append(label);

    btn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (typeof window.__scDesktopNotify === 'function') window.__scDesktopNotify();
      text.textContent = 'Opened in your browser…';
      setTimeout(() => { text.textContent = 'Continue with Google in browser'; }, 4000);
    });

    wrapper.append(btn);
    return wrapper;
  }

  function ensureButton() {
    if (document.querySelector(`[${BUTTON_ATTR}="button"]`)) return;
    const googleBtn = document.querySelector('button[data-testid="sign_in_up_provider_google"]') ||
      [...document.querySelectorAll('button')].find(b => /continue with google/i.test(b.textContent || ''));
    if (!googleBtn) return;
    // Each provider button sits in its own <div> inside the provider list
    const googleWrapper = googleBtn.parentElement;
    if (!googleWrapper || !googleWrapper.parentElement) return;
    googleWrapper.after(makeButton(googleBtn));
  }

  ensureButton();
  // The sign-in page is a single-page app that re-renders, so keep the button in place
  const observer = new MutationObserver(() => ensureButton());
  observer.observe(document.documentElement, { childList: true, subtree: true });
  return true;
})();
