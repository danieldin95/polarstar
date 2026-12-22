function preferredLanguage() {
    const saved = $.cookie("lang");
    if (saved === "en" || saved === "en-US") return "en-US";
    if (saved === "zh" || saved === "zh-CN") return "zh-CN";
    // Only the two bundled catalogs are available, including for regional locales.
    return /^zh(?:-|$)/i.test(navigator.language) ? "zh-CN" : "en-US";
}

export class I18N {
    static i(key, param1) {
        return $.i18n(key, param1);
    }

    static i18n(key, param1) {
        return $.i18n(key, param1);
    }

    static async promise(locale = preferredLanguage()) {
        const i18n = $.i18n();
        if (!i18n.messageStore.get(locale, "login")) {
            await i18n.load(`/static/i18n/${locale}.json`, locale);
        }
        if (locale !== "en-US" && !i18n.messageStore.get(locale, "login")) {
            return this.promise("en-US");
        }
        i18n.locale = locale;
        document.documentElement.lang = locale;
    }

    static saveLanguage(locale) {
        if (locale !== "zh-CN" && locale !== "en-US") return;
        // The old preferences dialog wrote a session cookie scoped to /ui.
        $.removeCookie("lang", {path: "/ui"});
        $.cookie("lang", locale, {path: "/", expires: 365});
    }

    static changeLanguage(locale) {
        this.saveLanguage(locale);
        if (locale !== document.documentElement.lang) window.location.reload();
    }

    static bindLanguageSwitch(button, translateInPlace) {
        const update = () => {
            const chinese = document.documentElement.lang === "zh-CN";
            button.find("[data-language-name]").attr("lang", chinese ? "en-US" : "zh-CN")
                .text(chinese ? "English" : "简体中文");
            button.attr("title", this.i("switch language"));
        };
        update();
        button.on("click", async () => {
            const next = document.documentElement.lang === "zh-CN" ? "en-US" : "zh-CN";
            if (!translateInPlace) {
                this.changeLanguage(next);
                return;
            }
            button.prop("disabled", true);
            try {
                await this.promise(next);
                if (document.documentElement.lang === next) this.saveLanguage(next);
                translateInPlace();
                update();
            } finally {
                button.prop("disabled", false);
            }
        });
    }
}
