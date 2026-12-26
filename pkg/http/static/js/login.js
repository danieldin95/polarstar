import {LoginWid} from "./widget/login.js";
import {I18N} from "./lib/i18n.js";


$(function() {
    // The server invalidates the HttpOnly session on the login page.
    I18N.promise().then(function () {
        new LoginWid({
            parent: "#login",
        })
    })
});
