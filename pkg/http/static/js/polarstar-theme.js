// Both the login page and the console load this before their stylesheets.
(() => {
    const root = document.documentElement;
    if (root.dataset.manager === "true") {
        // Restore the collapsed rail before paint; the module keeps it in sync
        // and owns the toggle. Storage may be unavailable in private mode.
        try {
            if (localStorage.getItem("polarstar.nav-collapsed") === "1") {
                document.documentElement.classList.add("polarstar-collapsed");
            }
        } catch (e) {
            // Keep the rail expanded.
        }
    }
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
    // Mobile browsers can give the embedded SVG the system theme instead of the page theme.
    function syncLoginScene() {
        const scene = document.querySelector("object.login-scene");
        const palette = scene?.contentDocument?.getElementById("dark-palette");
        if (palette?.sheet) palette.sheet.media.mediaText = root.dataset.theme === "dark" ? "all" : "not all";
    }
    function applyTheme() {
        const fallback = followSystem && !system.matches ? "light" : "dark";
        root.dataset.theme = saved === "light" || saved === "dark" ? saved : fallback;
        syncLoginScene();
    }
    restoreTheme();
    document.addEventListener("DOMContentLoaded", () => {
        const scene = document.querySelector("object.login-scene");
        if (!scene) return;
        scene.addEventListener("load", syncLoginScene);
        syncLoginScene();
    });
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
