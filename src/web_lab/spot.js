(function (selectors) {
  var KEY = "__ccSpot";
  var store = window[KEY];
  if (!store) {
    store = window[KEY] = { saved: new Map(), found: [] };
  }
  function restore() {
    for (var entry of store.saved.entries()) {
      var el = entry[0];
      var props = entry[1];
      for (var prop in props) {
        var value = props[prop][0];
        var priority = props[prop][1];
        if (value) el.style.setProperty(prop, value, priority);
        else el.style.removeProperty(prop);
      }
    }
    store.saved.clear();
    store.found = [];
  }
  restore();
  if (!Array.isArray(selectors) || !selectors.length) {
    return { matched: 0, selectors: 0, scrolled: false };
  }
  var found = [];
  var seen = new Set();
  function push(el, limit) {
    if (!el || el.nodeType !== 1 || found.length >= limit || seen.has(el)) return;
    if (typeof el.closest === "function" && el.closest("[data-cc-picker-toolbox]")) return;
    seen.add(el);
    found.push(el);
  }
  for (var spec of selectors) {
    if (!spec || typeof spec.selector !== "string") continue;
    var selector = spec.selector.trim();
    if (!selector || selector === ":scope") continue;
    var limit = Math.min(240, found.length + (spec.all ? 200 : 1));
    try {
      if (spec.kind === "xpath") {
        var snapshot = document.evaluate(
          selector,
          document,
          null,
          XPathResult.ORDERED_NODE_SNAPSHOT_TYPE,
          null
        );
        var count = Math.min(snapshot.snapshotLength, limit);
        for (var i = 0; i < count; i++) {
          var node = snapshot.snapshotItem(i);
          var el = node && (node.nodeType === 1 ? node : node.parentElement);
          push(el, limit);
        }
      } else {
        var list = document.querySelectorAll(selector);
        var n = Math.min(list.length, limit);
        for (var j = 0; j < n; j++) push(list[j], limit);
      }
    } catch (_) {
      continue;
    }
  }
  if (!found.length) {
    return { matched: 0, selectors: selectors.length, scrolled: false };
  }
  for (var target of found) {
    var saved = {};
    saved["background-color"] = [
      target.style.getPropertyValue("background-color"),
      target.style.getPropertyPriority("background-color")
    ];
    saved["outline"] = [
      target.style.getPropertyValue("outline"),
      target.style.getPropertyPriority("outline")
    ];
    saved["outline-offset"] = [
      target.style.getPropertyValue("outline-offset"),
      target.style.getPropertyPriority("outline-offset")
    ];
    store.saved.set(target, saved);
    target.style.setProperty("background-color", "rgba(30, 36, 43, 0.12)", "important");
    target.style.setProperty("outline", "2px solid #1e242b", "important");
    target.style.setProperty("outline-offset", "-2px", "important");
  }
  store.found = found;
  var first = found[0];
  try {
    first.scrollIntoView({ behavior: "auto", block: "center", inline: "nearest" });
  } catch (_) {
    try {
      first.scrollIntoView();
    } catch (_) {}
  }
  return { matched: found.length, selectors: selectors.length, scrolled: true };
})