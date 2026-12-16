// All / Frequent filter for the maps and pass lists (home page and region
// pages). The choice sets data-filter on every [data-filter-scope]; CSS dims
// passes that are not frequent on the map and hides them in the list. It is
// remembered for the visit (sessionStorage), so it carries across regions.
(function () {
  "use strict";
  var KEY = "passFilter";
  var scopes = document.querySelectorAll("[data-filter-scope]");
  if (!scopes.length) return;

  function apply(filter) {
    scopes.forEach(function (s) { s.dataset.filter = filter; });
    document.querySelectorAll(".filterChip").forEach(function (b) {
      b.setAttribute("aria-pressed", String(b.dataset.filter === filter));
    });
    document.querySelectorAll(".filterNote").forEach(function (n) { n.hidden = filter !== "frequent"; });
  }

  document.querySelectorAll(".filterChips").forEach(function (g) { g.hidden = false; });
  document.addEventListener("click", function (e) {
    var b = e.target.closest("button[data-filter]");
    if (!b) return;
    apply(b.dataset.filter);
    try { sessionStorage.setItem(KEY, b.dataset.filter); } catch (err) { /* storage off: fine */ }
  });
  var saved = null;
  try { saved = sessionStorage.getItem(KEY); } catch (err) { /* storage off */ }
  apply(saved === "frequent" ? "frequent" : "all");
})();
