// "Show:" chips for the maps and pass lists (home page and region pages). A chip is
// on by default unless it has data-default="off". Switching one off sets data-hide-<name> on every
// [data-filter-scope], and CSS dims or removes what it names. The choice is
// remembered for the visit (sessionStorage), so it carries across pages.
(function () {
  "use strict";
  var scopes = document.querySelectorAll("[data-filter-scope]");
  if (!scopes.length) return;

  function key(name) { return "mapShow:" + name; }

  function apply(name, shown) {
    scopes.forEach(function (s) { s.toggleAttribute("data-hide-" + name, !shown); });
    document.querySelectorAll('.filterChip[data-show="' + name + '"]').forEach(function (b) {
      b.setAttribute("aria-pressed", String(shown));
    });
    document.querySelectorAll('.filterNote[data-note="' + name + '"]').forEach(function (n) { n.hidden = shown; });
  }

  function set(name, shown) {
    apply(name, shown);
    try { sessionStorage.setItem(key(name), shown ? "1" : "0"); } catch (err) { /* storage off: fine */ }
  }

  document.querySelectorAll(".filterChips").forEach(function (g) { g.hidden = false; });
  document.querySelectorAll(".filterChip[data-show]").forEach(function (b) {
    var saved = null;
    try { saved = sessionStorage.getItem(key(b.dataset.show)); } catch (err) { /* storage off */ }
    apply(b.dataset.show, saved === null ? b.dataset.default !== "off" : saved === "1");
  });
  document.addEventListener("click", function (e) {
    var b = e.target.closest("button[data-show]");
    if (!b) return;
    // The note under a region's pass list only ever switches things back on.
    set(b.dataset.show, b.classList.contains("filterChip") ? b.getAttribute("aria-pressed") !== "true" : true);
  });
})();
