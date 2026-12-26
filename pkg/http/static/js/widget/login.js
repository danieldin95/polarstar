import {I18N} from "../lib/i18n.js";
import {Widget} from "./widget.js";
import {Location} from "../lib/location.js";

// API tokens use this prefix (service.TokenPlainPrefix); a cheap client-side
// check gives the user instant feedback instead of a full page reload.
const TOKEN_PREFIX = "lst_";


export class LoginWid extends Widget {
    // {
    //   parent: "#container"
    // }
    constructor(props) {
        super(props);
        this.props = props;
        this.parent = props.parent;
        this.mode = "password";
        if (props.alias) {
            this._alias = props.alias;
        }
        this.brand = props.brand || "LightStar";
        this.brandURL = props.brandURL || "https://github.com/danieldin95/lightstars";
        this.brandDesc = props.brandDesc || "";
        this.user = $.cookie(props.userCookie || 'user');
        if (!this.user) {
            this.user = ""
        }
        this.refresh();
        this.loading();
    }

    refresh() {
        $(this.parent).html(this.render());
        this.translate();
    }

    translate() {
        this.title(I18N.i("login"));
        const parent = $(this.parent);
        parent.find("[data-i18n]").i18n();
        if (!this.brandDesc) parent.find(".login-tagline").text(I18N.i("brand tagline"));
        if (this.errorKey) parent.find("#login-error").text(I18N.i(this.errorKey));
    }

    loading() {
        let parent = $(this.parent);
        // Keep the form, credentials and selected login mode intact.
        I18N.bindLanguageSwitch(parent.find("#polarstar-language"), () => this.translate());
        parent.find('[data-login-mode]').off('click.login').on('click.login', (e) => {
            this.setMode($(e.currentTarget).attr('data-login-mode'));
        });
        parent.find('#password-app').on('click', function () {
            const password = parent.find('#password');
            const show = password.attr('type') === 'password';
            password.attr('type', show ? 'text' : 'password').focus();
            $(this).attr('aria-pressed', String(show));
            $(this).find('i').toggleClass('bi-eye', !show).toggleClass('bi-eye-slash', show);
        });
        parent.find('#token').off('input.login').on('input.login', () => this.clearError());
        parent.find('form').off('submit.login').on('submit.login', (e) => this.submit(e));
        // The decorative SVG ignores pointer events, so background clicks land on the body.
        $(document.body).off('click.loginScene').on('click.loginScene', (event) => {
            if (event.target !== document.body || window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
                return;
            }
            const svg = document.querySelector('.login-scene')?.contentDocument?.documentElement;
            if (!svg) return;
            // Apply the reset before restoring every animation, including finished flashes.
            svg.classList.add('restart');
            svg.getBoundingClientRect();
            svg.classList.remove('restart');
        });
        this.setMode(this.mode);
    }

    // Switch between username/password and API-token login. Fields of the
    // hidden pane are disabled so only the visible credentials are posted.
    setMode(mode) {
        mode = mode === "token" ? "token" : "password";
        this.mode = mode;
        let parent = $(this.parent);
        parent.find('[data-login-mode]').each((index, element) => {
            let button = $(element);
            let active = button.attr('data-login-mode') === mode;
            button.toggleClass('active', active).attr('aria-pressed', active ? "true" : "false");
        });
        parent.find('[data-login-pane]').each((index, element) => {
            let pane = $(element);
            pane.toggleClass('d-none', pane.attr('data-login-pane') !== mode);
        });
        parent.find('[data-login-pane="password"] input').prop('disabled', mode !== "password");
        parent.find('[data-login-pane="token"] input').prop('disabled', mode !== "token");
        this.clearError();
        parent.find(mode === "token" ? '#token' : '#name').trigger('focus');
    }

    submit(e) {
        if (this.mode !== "token") {
            return true;
        }
        let token = ($(this.parent).find('#token').val() || "").trim();
        if (!token) {
            e.preventDefault();
            this.showError("token required");
            return false;
        }
        if (token.indexOf(TOKEN_PREFIX) !== 0) {
            e.preventDefault();
            this.showError("invalid token");
            return false;
        }
        return true;
    }

    showError(key) {
        this.errorKey = key;
        let parent = $(this.parent);
        parent.find('#login-error').text(I18N.i(key)).removeClass('d-none');
        parent.find(this.mode === "token" ? '#token' : '#name').trigger('focus');
    }

    clearError() {
        this.errorKey = null;
        $(this.parent).find('#login-error').addClass('d-none').text("");
    }

    next() {
        let page = Location.get();
        let query = Location.query();
        return page + "?" + query;
    }

    render() {
        const form = $(`
        <form action="" method="post" class="login">
            <input type="hidden" name="next"/>
            <header>
                <h1><a></a></h1>
                <button type="button" id="polarstar-language"><span data-language-name></span></button>
                <button type="button" id="polarstar-theme" data-i18n="[aria-label]toggle theme">
                    <i class="bi bi-sun" aria-hidden="true"></i>
                    <i class="bi bi-moon" aria-hidden="true"></i>
                </button>
            </header>
            <div class="login-modes" role="group" data-i18n="[aria-label]login">
                <button type="button" data-login-mode="password" data-i18n="[aria-label]login with password">
                    <span data-i18n="password"></span>
                </button>
                <button type="button" data-login-mode="token" data-i18n="[aria-label]login with token">
                    <span data-i18n="access token"></span>
                </button>
            </div>
            <div id="login-error" class="alert alert-danger d-none py-2" role="alert"></div>
            <div data-login-pane="password">
                <label for="name" data-i18n="username"></label>
                <div class="login-field">
                    <i class="bi bi-person" aria-hidden="true"></i>
                    <input type="text" id="name" name="name" autocomplete="username"/>
                </div>
                <label for="password" data-i18n="password"></label>
                <div class="login-field">
                    <i class="bi bi-lock" aria-hidden="true"></i>
                    <input type="password" id="password" name="password" autocomplete="current-password"/>
                    <button type="button" id="password-app" aria-pressed="false" data-i18n="[aria-label]show password">
                        <i class="bi bi-eye" aria-hidden="true"></i>
                    </button>
                </div>
            </div>
            <div data-login-pane="token" class="d-none">
                <label for="token" data-i18n="access token"></label>
                <div class="login-field">
                    <i class="bi bi-key" aria-hidden="true"></i>
                    <input type="password" id="token" name="token" autocomplete="off" placeholder="lst_..."
                           aria-describedby="token-hint"/>
                </div>
                <p id="token-hint" data-i18n="token login hint"></p>
            </div>
            <button id="submit" type="submit" data-i18n="login"></button>
            <p class="login-tagline"></p>
        </form>`);
        form.find('[name="next"]').val(this.next());
        form.find('#name').val(this.user);
        form.find('h1 a').attr('href', this.brandURL).text(this.brand);
        form.find('.login-tagline').text(this.brandDesc);
        return form;
    }
}
