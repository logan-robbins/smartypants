/* Smartypants explainer: what it is -> what it does -> how each thing works -> why.
 * One level per URL hash (#/capability/step). A level is generated on first
 * open by the server; this page polls until it is ready. Code appears only as
 * links (file:line), never as content. */
(function () {
  "use strict";
  var view = document.getElementById("view");
  var crumbs = document.getElementById("crumbs");
  var status = document.getElementById("status");
  var token = 0;

  function esc(value) {
    return String(value == null ? "" : value).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }

  function pathFromHash() {
    return location.hash.replace(/^#\/?/, "").split("/").filter(Boolean).map(decodeURIComponent);
  }

  function hashFor(ids) {
    return "#/" + ids.map(encodeURIComponent).join("/");
  }

  function links(list, root) {
    return '<div class="links">' + (list || []).map(function (l) {
      var label = l.file + ":" + l.startLine + (l.endLine !== l.startLine ? "–" + l.endLine : "");
      var href = root ? "vscode://file/" + encodeURI(root + "/" + l.file) + ":" + l.startLine : "#";
      return '<a class="code-link" href="' + esc(href) + '" title="Open ' + esc(label) + (l.symbol ? " (" + esc(l.symbol) + ")" : "") + ' in your editor"><span class="file">' + esc(l.file.split("/").pop()) + '</span><span class="lines">' + esc(label.slice(l.file.length + 1)) + "</span></a>";
    }).join("") + "</div>";
  }

  function renderCrumbs(trail, ids) {
    crumbs.innerHTML = trail.map(function (title, i) {
      var here = i === trail.length - 1;
      return (i ? '<span class="sep">›</span>' : "") + (here ? '<span class="here">' + esc(title) + "</span>" : '<a href="' + hashFor(ids.slice(0, i)) + '">' + esc(title) + "</a>");
    }).join("");
  }

  function renderTop(data) {
    var level = data.level;
    var ids = data.path;
    var audience = (level.audience || []).map(function (a) {
      return '<li class="who"><strong>' + esc(a.who) + "</strong><span>" + esc(a.how) + "</span>" + links(a.links, data.root) + "</li>";
    }).join("");
    var caps = level.items.map(function (item, i) {
      return '<li><article class="cap">' +
        '<span class="num">' + (i + 1) + "</span>" +
        "<h3>" + esc(item.title) + "</h3>" +
        '<p class="plain">' + esc(item.plain) + "</p>" +
        (item.why ? '<p class="why"><b>Why</b> ' + esc(item.why) + "</p>" : "") +
        links(item.links, data.root) +
        '<a class="open" href="' + hashFor(ids.concat(item.id)) + '">See how it works →</a></article></li>';
    }).join("");
    view.innerHTML =
      '<section class="hero"><p class="eyebrow">What it is</p><h1>' + esc(level.name) + '</h1><p class="lede">' + esc(level.oneLine) + "</p></section>" +
      '<section class="picture">' +
      '<div class="col"><p class="eyebrow">Who uses it</p><ul class="audience">' + audience + "</ul></div>" +
      '<div class="flow-arrow" aria-hidden="true"></div>' +
      '<div class="col wide"><p class="eyebrow">What it does</p><ol class="caps">' + caps + "</ol></div>" +
      "</section>" + footer(level);
  }

  function field(label, value, cls) {
    return value ? '<div class="field ' + (cls || "") + '"><span class="label">' + label + "</span><span>" + esc(value) + "</span></div>" : "";
  }

  function renderWalkthrough(data) {
    var level = data.level;
    var ids = data.path;
    var steps = level.items.map(function (item, i) {
      var lists = (item.rules.length ? '<div class="list rules"><span class="label">Rules</span><ul>' + item.rules.map(function (r) { return "<li>" + esc(r) + "</li>"; }).join("") + "</ul></div>" : "") +
        (item.limits.length ? '<div class="list limits"><span class="label">Limits</span><ul>' + item.limits.map(function (r) { return "<li>" + esc(r) + "</li>"; }).join("") + "</ul></div>" : "");
      return '<li class="step">' +
        '<div class="rail" aria-hidden="true"><span class="dot">' + (i + 1) + "</span></div>" +
        '<article class="card">' +
        '<header><h3>' + esc(item.title) + "</h3>" + (item.deeper ? '<a class="deeper" href="' + hashFor(ids.concat(item.id)) + '">Open this step →</a>' : '<span class="leaf">Nothing deeper</span>') + "</header>" +
        '<div class="lanes">' + field("Comes in", item.comesIn, "in") + '<div class="field happens"><span class="label">What happens</span><span>' + esc(item.happens) + "</span></div>" + field("Goes out", item.goesOut, "out") + "</div>" +
        '<div class="extras">' + field("Decides", item.decides, "decides") + field("Kept in", item.keptIn, "kept") + "</div>" +
        lists +
        (item.why ? '<p class="why"><b>Why</b> ' + esc(item.why) + "</p>" : "") +
        links(item.links, data.root) +
        "</article></li>";
    }).join("");
    view.innerHTML =
      '<section class="hero"><p class="eyebrow">How it works</p><h1>' + esc(level.title || data.trail[data.trail.length - 1]) + '</h1><p class="lede">' + esc(level.summary) + "</p></section>" +
      '<ol class="steps">' + steps + "</ol>" + footer(level);
  }

  function footer(level) {
    var u = level.usage || {};
    return '<footer class="meta">' + (level.cached ? "From the cache" : "Generated just now") + " · read " + level.read.files.length + " files" +
      (u.cost != null ? " · $" + Number(u.cost).toFixed(3) : "") + (u.elapsedMs ? " · " + Math.round(u.elapsedMs / 1000) + " s" : "") + (u.model ? " · " + esc(u.model) : "") + "</footer>";
  }

  function waiting(ids, seconds) {
    status.textContent = "Reading the code… " + (seconds || 0) + " s";
    if (!view.querySelector(".waiting")) {
      view.innerHTML = '<section class="waiting"><div class="pulse" aria-hidden="true"><i></i><i></i><i></i></div>' +
        "<h2>" + (ids.length ? "Opening this part" : "Reading the entry points and infrastructure") + "</h2>" +
        "<p>The first open reads the code behind it and explains it in plain language. After that it opens instantly.</p></section>";
    }
  }

  function failed(message, ids) {
    status.textContent = "";
    view.innerHTML = '<section class="failed"><h2>Could not explain this part</h2><p>' + esc(message) + '</p><button id="retry">Try again</button></section>';
    document.getElementById("retry").addEventListener("click", function () { load(ids); });
  }

  function load(ids) {
    var mine = ++token;
    if (!ids.length) renderCrumbs(["Overview"], ids);
    function poll() {
      fetch("/explain.json?path=" + encodeURIComponent(ids.join("/")), { cache: "no-store" })
        .then(function (res) { return res.json().then(function (body) { return { status: res.status, body: body }; }); })
        .then(function (r) {
          if (mine !== token) return;
          if (r.status === 202) { waiting(ids, r.body.seconds); setTimeout(poll, 1500); return; }
          if (r.status !== 200) { failed(r.body.error || "the server refused", ids); return; }
          status.textContent = "";
          renderCrumbs(r.body.trail, ids);
          document.title = r.body.trail[r.body.trail.length - 1] + " · Smartypants";
          if (r.body.level.kind === "top") renderTop(r.body); else renderWalkthrough(r.body);
          window.scrollTo(0, 0);
        })
        .catch(function (error) { if (mine === token) failed(error.message + " (is smartypants serve running?)", ids); });
    }
    poll();
  }

  window.addEventListener("hashchange", function () { load(pathFromHash()); });
  load(pathFromHash());
})();
