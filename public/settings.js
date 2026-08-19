/* Settings panel — currently theme, built to take more.
 *
 * Deliberately its own classic script and its own global (window.YanaSettings)
 * rather than more code in app.js: several branches are editing app.js at once,
 * and a theme picker has no business in the chat controller.
 *
 * The no-flash stamp lives inline in <head> (it has to run before first paint).
 * This file owns everything after that: the dialog, the radio group, the
 * localStorage write, and following the OS when the choice is "system".
 */
(function () {
  'use strict';

  var STORAGE_KEY = 'yana.theme';
  var VALID = ['system', 'dark', 'light'];

  var root = document.documentElement;
  var dialog = document.getElementById('settings-dialog');
  var openButton = document.getElementById('settings-open');
  var media = window.matchMedia ? window.matchMedia('(prefers-color-scheme: light)') : null;

  function stored() {
    try {
      var value = localStorage.getItem(STORAGE_KEY);
      return VALID.indexOf(value) === -1 ? 'system' : value;
    } catch (err) {
      return 'system';
    }
  }

  /** The concrete theme to paint, resolving "system" against the OS. */
  function resolve(choice) {
    if (choice === 'dark' || choice === 'light') return choice;
    return media && media.matches ? 'light' : 'dark';
  }

  function apply(choice) {
    root.setAttribute('data-theme', resolve(choice));
  }

  function setChoice(choice) {
    if (VALID.indexOf(choice) === -1) choice = 'system';
    try {
      // "system" is stored as the ABSENCE of a choice, which is exactly what
      // the inline head script reads: anything that is not dark/light falls
      // through to prefers-color-scheme there too.
      if (choice === 'system') localStorage.removeItem(STORAGE_KEY);
      else localStorage.setItem(STORAGE_KEY, choice);
    } catch (err) {
      /* private mode: the choice still applies for this page load */
    }
    apply(choice);
  }

  // Follow the OS while the user has not made an explicit choice.
  if (media) {
    var onSystemChange = function () {
      if (stored() === 'system') apply('system');
    };
    if (media.addEventListener) media.addEventListener('change', onSystemChange);
    else if (media.addListener) media.addListener(onSystemChange);
  }

  // Re-apply on load: the head script only knows dark/light, so a "system"
  // preference is resolved identically here — this is a no-op in practice and
  // a safety net if the two ever disagree.
  apply(stored());

  if (dialog && openButton) {
    var radios = dialog.querySelectorAll('input[name="theme-choice"]');

    function syncRadios() {
      var current = stored();
      for (var i = 0; i < radios.length; i += 1) radios[i].checked = radios[i].value === current;
    }

    for (var i = 0; i < radios.length; i += 1) {
      radios[i].addEventListener('change', function (e) {
        if (e.target.checked) setChoice(e.target.value);
      });
    }

    openButton.addEventListener('click', function () {
      syncRadios();
      // showModal gives Escape-to-dismiss, the focus trap and inertness of the
      // rest of the page for free. The <dialog> fallback is a no-op open().
      if (typeof dialog.showModal === 'function') dialog.showModal();
      else dialog.setAttribute('open', '');
    });

    // Click on the backdrop (the dialog element itself, outside the form).
    dialog.addEventListener('click', function (e) {
      if (e.target === dialog) dialog.close();
    });

    dialog.addEventListener('close', function () {
      openButton.focus();
    });

    syncRadios();
  }

  window.YanaSettings = { get: stored, set: setChoice, resolve: resolve };
})();
