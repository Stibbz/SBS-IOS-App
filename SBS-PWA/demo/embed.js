/* The app's side of compare.html: takes the design to show and the page to open. */
(function () {
  'use strict';
  window.addEventListener('message', (ev) => {
    if (ev.source !== window.parent || !ev.data) return;
    const { ux, go } = ev.data;
    if (go) {
      closeSheet();
      if (go === 'workout') {
        const next = nextWorkout();
        activeDay = next.dayIndex;
        viewWeek = next.week;
        activeItem = null;
        view = 'today';
      } else if (go === 'lift') { activeLift = 'bench'; view = 'lift'; } else view = go;
      render();
      window.scrollTo(0, 0);
    }
    if (ux) window.SBSUx.set(ux);
  });
  window.addEventListener('load', () => window.parent.postMessage({ sbsReady: true }, '*'));
}());
