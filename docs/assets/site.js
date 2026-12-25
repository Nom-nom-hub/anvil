// Small, dependency-free motion layer for the Anvil site:
// 1. Reveal sections as they enter the viewport.
// 2. Mark the current section in the BUILD / INSPECT / SHIP rail.
(function () {
  "use strict";

  var reduce = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  // Reveal on scroll.
  var reveal = document.querySelectorAll("[data-reveal]");
  if (!("IntersectionObserver" in window) || reduce) {
    for (var i = 0; i < reveal.length; i += 1) reveal[i].classList.add("in");
  } else {
    var revealObserver = new IntersectionObserver(
      function (entries) {
        entries.forEach(function (entry) {
          if (entry.isIntersecting) {
            entry.target.classList.add("in");
            revealObserver.unobserve(entry.target);
          }
        });
      },
      { rootMargin: "0px 0px -8% 0px", threshold: 0.06 },
    );
    reveal.forEach(function (el) { revealObserver.observe(el); });

    // If the page is restored mid-scroll, reveal what is already on screen at once.
    window.addEventListener("load", function () {
      reveal.forEach(function (el) {
        var r = el.getBoundingClientRect();
        if (r.top < window.innerHeight && r.bottom > 0) {
          el.classList.add("in");
          revealObserver.unobserve(el);
        }
      });
    });
  }

  // Scrollspy for the rail.
  var navLinks = Array.prototype.slice.call(document.querySelectorAll("[data-nav]"));
  var sections = navLinks
    .map(function (link) { return document.getElementById(link.getAttribute("data-nav")); })
    .filter(Boolean);

  function setActive(id) {
    navLinks.forEach(function (link) {
      var on = link.getAttribute("data-nav") === id;
      link.classList.toggle("on", on);
      if (on) link.setAttribute("aria-current", "true");
      else link.removeAttribute("aria-current");
    });
  }

  if (sections.length > 0) {
    var spy = new IntersectionObserver(
      function (entries) {
        var visible = entries
          .filter(function (entry) { return entry.isIntersecting; })
          .sort(function (a, b) { return a.boundingClientRect.top - b.boundingClientRect.top; });
        if (visible.length > 0) setActive(visible[0].target.id);
      },
      { rootMargin: "-35% 0px -55% 0px", threshold: 0 },
    );
    sections.forEach(function (section) { spy.observe(section); });

    // Near the bottom the last section wins; at the very top the hero wins.
    window.addEventListener("scroll", function () {
      var atTop = window.scrollY < 120;
      var atBottom = window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 4;
      if (atTop) setActive("top");
      else if (atBottom) setActive(sections[sections.length - 1].id);
    }, { passive: true });

    setActive("top");
  }
})();
