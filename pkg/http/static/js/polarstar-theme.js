// Both the login page and the console load this before their stylesheets.
(() => {
    const root = document.documentElement;
    const key = document.currentScript.dataset.themeKey || "polarstar.theme";
    const system = window.matchMedia("(prefers-color-scheme: dark)");
    const followSystem = key !== "polarstar.theme";
    let saved;

    function restoreTheme() {
        try {
            saved = localStorage.getItem(key);
        } catch {
            // Keep the in-page choice when storage is unavailable.
        }
        applyTheme();
    }
    function applyTheme() {
        const fallback = followSystem && !system.matches ? "light" : "dark";
        root.dataset.theme = saved === "light" || saved === "dark" ? saved : fallback;
    }
    restoreTheme();
    // Back/forward navigation can restore the login page without rerunning scripts.
    window.addEventListener("pageshow", (event) => {
        if (event.persisted) restoreTheme();
    });
    if (followSystem) system.addEventListener("change", applyTheme);

    // The login widget is inserted after the translation files have loaded.
    document.addEventListener("click", (event) => {
        if (!event.target.closest("#polarstar-theme")) return;
        saved = root.dataset.theme === "light" ? "dark" : "light";
        applyTheme();
        try {
            localStorage.setItem(key, saved);
        } catch {
            // Storage can be blocked. Keep the choice for this page.
        }
    });
})();
