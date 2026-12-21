// Both the login page and the console load this before their stylesheets.
(() => {
    const root = document.documentElement;
    const key = "polarstar.theme";
    try {
        root.dataset.theme = localStorage.getItem(key) === "light" ? "light" : "dark";
    } catch {
        root.dataset.theme = "dark";
    }

    document.addEventListener("DOMContentLoaded", () => {
        const toggle = document.getElementById("polarstar-theme");
        if (!toggle) return;
        toggle.addEventListener("click", () => {
            root.dataset.theme = root.dataset.theme === "light" ? "dark" : "light";
            try {
                localStorage.setItem(key, root.dataset.theme);
            } catch {
                // Storage can be blocked. Keep the choice for this page.
            }
        });
    });
})();
