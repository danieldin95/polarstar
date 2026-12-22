import {FormModalWid} from "../form/formmodal.js";
import {I18N} from "../../lib/i18n.js";


export class PreferencesWid extends FormModalWid {
    // {
    //   id: ""
    // }
    constructor (props) {
        super(props);

        this.render();
        this.loading();
        const language = this.view.find("#lang");
        this.container().off("show.bs.modal.preferences").on("show.bs.modal.preferences", () => {
            language.val(document.documentElement.lang);
        });
        this.onsubmit(() => I18N.changeLanguage(language.val()));
    }

    template(props) {
        return this.compile(`
        <div class="modal-dialog modal-dialog-centered model-md" role="document">
            <div class="modal-content ">
                <div class="modal-header">
                    <h7 class="page-head">
                        <span class="page-mark tone-sky"><i class="bi bi-sliders" aria-hidden="true"></i></span>
                        <span>{{'preferences' | i}}</span>
                    </h7>
                </div>
                <div class="modal-body">
                    <form id="form-preferences">
                        <div class="form-group">
                            <label for="lang" class="col-form-label-sm">{{'language and region' | i}}</label>
                            <div class="input-group">
                                <select class="select-lg" id="lang" name="lang">
                                    <option value="en-US">English (US)</option>
                                    <option value="zh-CN">简体中文 (中国)</option>
                                </select>
                            </div>
                        </div>
                    </form>
                </div>
                <div id="" class="modal-footer">
                    <button name="cancel-btn" class="btn btn-outline-dark btn-sm">{{'cancel' | i}}</button>
                    <button name="finish-btn" class="btn btn-outline-success btn-sm">{{'save' | i}}</button>
                </div>
            </div>
        </div>`);
    }
}
