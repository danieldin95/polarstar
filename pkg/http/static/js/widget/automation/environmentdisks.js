import {I18N} from "../../lib/i18n.js";

// The ordered list is per VM. The system disk always comes from its template/image.
const MAX_DISKS = 8;
const MAX_GIB = 16384;

export function renderDataDisks(host, disks = []) {
    host.empty().addClass("d-flex flex-wrap align-items-center");
    const add = $("<button>", {type: "button", class: "btn btn-sm btn-outline-secondary mt-1",
        "data-add-disk": "", text: "+ " + I18N.i("add data disk")}).appendTo(host);
    const refresh = () => {
        const rows = host.children("[data-disk-row]");
        rows.each((index, row) => {
            const name = I18N.i("data disk") + " " + (index + 1);
            $(row).find("label").text(name);
            $(row).find("input").attr("aria-label", name + " (GiB)");
            $(row).find("button").attr("aria-label", I18N.i("remove data disk") + " " + (index + 1));
        });
        add.prop("disabled", rows.length >= MAX_DISKS);
    };
    const append = (size) => {
        const row = $(`<div class="input-group input-group-sm w-auto mr-2 mt-1" data-disk-row>
            <div class="input-group-prepend"><label class="input-group-text"></label></div>
            <input type="number" class="form-control" style="width:6rem" min="1" max="${MAX_GIB}" required>
            <div class="input-group-append">
                <span class="input-group-text">GiB</span>
                <button type="button" class="btn btn-outline-danger" data-remove-disk>
                    <i class="bi bi-x-lg" aria-hidden="true"></i>
                </button>
            </div></div>`);
        row.find("button").on("click", () => {
            row.remove();
            refresh();
        });
        row.insertBefore(add);
        refresh();
        return row.find("input").val(size);
    };
    add.on("click", () => append(8).trigger("focus"));
    disks.forEach((disk) => append(disk.sizeGiB));
}

export function readDataDisks(host) {
    const fields = host.find("[data-disk-row] input").get();
    if (fields.length > MAX_DISKS || fields.some((field) => !field.checkValidity())) return null;
    return fields.map((field) => ({sizeGiB: field.valueAsNumber}));
}
