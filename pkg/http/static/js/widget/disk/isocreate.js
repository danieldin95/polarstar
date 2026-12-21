import {FormModalWid} from "../form/formmodal.js";
import {I18N} from "../../lib/i18n.js";
import {DataStoreApi} from "../../api/datastoresapi.js";
import {IsoApi} from "../../api/isoapi.js";


export class IsoCreateWid extends FormModalWid {
    //
    constructor (props) {
        super(props);
        this.usedDriveSeqs = new Set();

        this.render();
        this.loading();
    }

    setUsedSeqs({driveSeqs}) {
        this.usedDriveSeqs = new Set(driveSeqs || []);
        // Refreshing the options in place keeps the dialog's .modal-dialog
        // alive during Bootstrap's opening transition.
        this.renderSeqOptions();
    }

    renderSeqOptions() {
        let seqSelector = this.view.find("select[name='seq']");
        let current = seqSelector.val();
        seqSelector.find("option").remove();
        for (let i = 1; i <= 26; i++) {
            if (!this.usedDriveSeqs.has(i)) {
                seqSelector.append(new Option(i, i));
            }
        }
        if (current && !this.usedDriveSeqs.has(Number(current))) {
            seqSelector.val(current);
        }
    }

    render() {
        super.render();
        this.renderSeqOptions();

        const listStores = this.props.listStores || ((done) =>
            new DataStoreApi().list(this, ({resp}) => done(resp.items)));
        const listISOs = this.props.listISOs || ((store, done) =>
            new IsoApi().list(store, ({resp}) => done(resp)));
        const stores = this.view.find("[name=datastore]").empty();
        const sources = this.view.find("[name=source]").empty();
        const finish = this.view.find("[name=finish-btn]");
        const empty = (select, label) => select.empty().append(new Option(I18N.i(label), ""));
        empty(stores, "loading");
        finish.prop("disabled", true);
        let request = 0;
        const refresh = () => {
            const seq = ++request;
            finish.prop("disabled", true);
            if (!stores.val()) {
                empty(sources, "no ISO files");
                return;
            }
            empty(sources, "loading");
            listISOs(stores.val(), (files) => {
                if (seq !== request) return;
                sources.empty();
                for (const file of files || []) {
                    // The node ISO inventory also lists disk images.
                    if (/\.(iso|ISO)$/.test(file.path)) sources.append(new Option(file.path, file.path));
                }
                if (!sources.val()) empty(sources, "no ISO files");
                finish.prop("disabled", !sources.val());
            });
        };
        stores.on("change", refresh);
        listStores((items) => {
            stores.empty();
            for (const item of items || []) {
                stores.append(new Option(item.name, item.name));
            }
            if (!stores.val()) empty(stores, "no datastores");
            refresh();
        });
    }

    template() {
        return this.compile(`
        <div class="modal-dialog modal-dialog-centered model-md" role="document">
        <div class="modal-content">
            <div class="modal-header">
                <h7 class="modal-title page-head">
                    <span class="page-mark tone-amber"><i class="bi bi-disc" aria-hidden="true"></i></span>
                    <span>{{'add cdrom' | i}}</span>
                </h7>
            </div>
            <div id="" class="modal-body">
                <form name="disk-new">
                    <div class="form-group">
                        <label for="datastore" class="col-form-label-sm">{{'datastore location' | i}}</label>
                        <div class="input-group">
                            <select class="select-lg" id="datastore" name="datastore"></select>
                        </div>
                    </div>
                    <div class="form-group">
                        <label for="source" class="col-form-label-sm">{{'select ISO file' | i}}</label>
                        <div class="input-group">
                            <select class="form-control form-control-sm" id="source" name="source"></select>
                        </div>
                    </div>
                    <div class="form-group">
                        <label for="seq" class="col-form-label-sm ">{{'sequence number' | i}}</label>
                        <div class="input-group">
                            <select class="select-lg" id="seq" name="seq">
                                <option value="1" selected>1</option>
                                <option value="2">2</option>
                                <option value="3">3</option>
                                <option value="4">4</option>
                            </select>
                        </div>              
                    </div>                    
                </form>
            </div>
            <div id="" class="modal-footer">
                <button name="cancel-btn" class="btn btn-outline-dark btn-sm">{{'cancel' | i}}</button>
                <button name="finish-btn" class="btn btn-outline-success btn-sm">{{'add' | i}}</button>
            </div>
        </div>
        </div>`);
    }
}
