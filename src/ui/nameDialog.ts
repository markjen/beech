import './nameDialog.css';

import { navLayers, registerNavLayer, type NavLayer } from '../input/focusNav';

// An in-app replacement for the browser prompt dialog, which Electron does not
// support ("prompt() is not supported") — every naming flow in the Steam
// build (save/rename checkpoint, new/rename beach) threw instead of
// asking (#347). Resolves the entered name, or null when cancelled,
// matching prompt()'s contract so callers keep their null checks.

export function askName(title: string, initial = ''): Promise<string | null> {
  return new Promise((resolve) => {
    const wrap = document.createElement('div');
    wrap.className = 'name-dialog-wrap';
    wrap.innerHTML = `
      <div class="name-dialog-scrim"></div>
      <form class="name-dialog" role="dialog" aria-modal="true" aria-label="">
        <label class="name-dialog-title" for="name-dialog-input"></label>
        <input id="name-dialog-input" type="text" maxlength="60" autocomplete="off" />
        <div class="name-dialog-acts">
          <button type="button" class="action" data-act="name-cancel">cancel</button>
          <button type="submit" class="action" data-act="name-ok">save</button>
        </div>
      </form>`;
    const form = wrap.querySelector<HTMLFormElement>('.name-dialog')!;
    form.setAttribute('aria-label', title);
    wrap.querySelector('.name-dialog-title')!.textContent = title;
    const input = wrap.querySelector<HTMLInputElement>('input')!;
    input.value = initial;
    input.setAttribute('aria-label', title);
    const previouslyFocused = document.activeElement as HTMLElement | null;
    let done = false;
    // a nav layer while open, so arrows/gamepad stay in the dialog and
    // Back/Escape cancels it instead of closing the sheet underneath
    const layer: NavLayer = { el: wrap, label: 'name-dialog', isOpen: () => !done, close: () => finish(null) };
    const finish = (value: string | null) => {
      if (done) return;
      done = true;
      const i = navLayers.indexOf(layer);
      if (i >= 0) navLayers.splice(i, 1);
      wrap.remove();
      previouslyFocused?.focus?.();
      resolve(value);
    };
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      finish(input.value);
    });
    wrap.querySelector('[data-act="name-cancel"]')!.addEventListener('click', () => finish(null));
    wrap.querySelector('.name-dialog-scrim')!.addEventListener('pointerdown', () => finish(null));
    wrap.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        finish(null);
      } else if (e.key === 'Tab') {
        // aria-modal: keep Tab cycling inside the dialog
        const focusables = [input, ...wrap.querySelectorAll<HTMLButtonElement>('button')];
        const i = focusables.indexOf(document.activeElement as HTMLButtonElement);
        const next = focusables[(i + (e.shiftKey ? -1 : 1) + focusables.length) % focusables.length];
        e.preventDefault();
        next.focus();
      }
    });
    registerNavLayer(layer);
    document.body.appendChild(wrap);
    input.focus();
    input.select();
  });
}
