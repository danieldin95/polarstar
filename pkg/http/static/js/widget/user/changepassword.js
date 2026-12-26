import {FormModalWid} from "../form/formmodal.js";
import {I18N} from "../../lib/i18n.js";


export class ChangePasswordWid extends FormModalWid {
    // {
    //   id: ""
    // }
    constructor (props) {
        super(props);

        this.render();
        this.loading();
    }

    render() {
        super.render();
    }

    loading() {
        super.loading();
        this.view.find(".js-password-toggle").off("click.password").on("click.password", function () {
            const input = $(this).closest(".input-group").find("input");
            const show = input.attr("type") === "password";
            input.attr("type", show ? "text" : "password").trigger("focus");
            $(this).attr("aria-pressed", String(show))
                .attr("aria-label", I18N.i(show ? "hide password" : "show password"))
                .attr("title", I18N.i(show ? "hide password" : "show password"))
                .find("i").toggleClass("bi-eye", !show).toggleClass("bi-eye-slash", show);
        });
    }

    template(props) {
        return this.compile(`
        <div class="modal-dialog modal-dialog-centered model-md" role="document">
            <div class="modal-content ">
                <div class="modal-header">
                    <h7 class="page-head">
                        <span class="page-mark tone-amber"><i class="bi bi-key" aria-hidden="true"></i></span>
                        <span>{{'change user password' | i}}</span>
                    </h7>
                </div>
                <div class="modal-body">
                    <form id="form-change">
                        <div class="form-group">
                            <label for="old" class="col-form-label-sm">{{'old password' | i}}</label>
                            <div class="input-group">
                                <input type="password" class="form-control form-control-sm" id="old" name="old" autocomplete="current-password" value="" autofocus/>
                                <div class="input-group-append">
                                    <button type="button" class="btn btn-outline-dark btn-sm js-password-toggle"
                                            aria-pressed="false" aria-label="{{'show password' | i}}"
                                            title="{{'show password' | i}}"><i class="bi bi-eye" aria-hidden="true"></i></button>
                                </div>
                            </div>
                        </div>
                        <div class="form-group">
                            <label for="new" class=" col-form-label-sm">{{'new password' | i}}</label>
                            <div class="input-group">
                                <input type="password" class="form-control form-control-sm" id="new" name="new" autocomplete="new-password" value=""/>
                                <div class="input-group-append">
                                    <button type="button" class="btn btn-outline-dark btn-sm js-password-toggle"
                                            aria-pressed="false" aria-label="{{'show password' | i}}"
                                            title="{{'show password' | i}}"><i class="bi bi-eye" aria-hidden="true"></i></button>
                                </div>
                            </div>
                        </div>
                        <div class="form-group">
                            <label for="repeat" class="col-form-label-sm">{{'repeat new password' | i}}</label>
                            <div class="input-group">
                                <input type="password" class="form-control form-control-sm" id="repeat" name="repeat" autocomplete="new-password" value=""/>
                                <div class="input-group-append">
                                    <button type="button" class="btn btn-outline-dark btn-sm js-password-toggle"
                                            aria-pressed="false" aria-label="{{'show password' | i}}"
                                            title="{{'show password' | i}}"><i class="bi bi-eye" aria-hidden="true"></i></button>
                                </div>
                            </div>
                        </div>
                    </form>
                </div>
                <div id="" class="modal-footer">
                    <button name="cancel-btn" class="btn btn-outline-dark btn-sm">{{'cancel' | i}}</button>
                    <button name="finish-btn" class="btn btn-outline-success btn-sm">{{'change' | i}}</button>
                </div>
            </div>
        </div>`);
    }
}
