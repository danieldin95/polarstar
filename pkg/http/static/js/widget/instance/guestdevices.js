import {I18N} from "../../lib/i18n.js";
import {Alert} from "../../lib/alert.js";
import {Permission} from "../../lib/permission.js";
import {DiskCreateWid} from "../disk/diskcreate.js";
import {IsoCreateWid} from "../disk/isocreate.js";
import {InterfaceCreateWid} from "../interface/interfacecreate.js";
import {SnapshotCreateWid} from "../snapshot/snapshotcreate.js";

// Disk targets are one-based by letter. Libvirt also reports PCI slots as
// hex strings without a 0x prefix, independently of the target name.
function diskSlots(disks, bus) {
    const prefix = {virtio: "vd", scsi: "sd", ide: "hd"}[bus];
    const used = new Set();
    for (const disk of disks) {
        const dev = disk.device || "";
        if (dev.startsWith(prefix) && dev.length === 3) used.add(dev.charCodeAt(2) - 96);
        if (bus === "virtio" && disk.addrType === "pci") used.add(parseInt(disk.addrSlot, 16));
    }
    return used;
}

const dialogs = {
    disk: DiskCreateWid,
    cdrom: IsoCreateWid,
    interface: InterfaceCreateWid,
    snapshot: SnapshotCreateWid,
};

const confirmations = {
    "remove-disk": ["disk", "remove disk", "remove disk warning"],
    "remove-cdrom": ["disk", "detach cdrom", "detach cdrom warning"],
    "remove-interface": ["interface", "remove network interface", "remove interface warning"],
    "remove-snapshot": ["snapshot", "remove snapshot", "remove snapshot warning"],
    "revert-snapshot": ["snapshot", "revert snapshot", "revert snapshot warning"],
};

export class GuestDevices {
    constructor(page) {
        this.page = page;
        this.modal = $(page.id("#guest-device-modal"));
        this.busy = false;
        this.admin = Permission.has("admin");
        this.modal.on("hide.bs.modal.devices", (event) => {
            if (this.busy && page.alive) event.preventDefault();
        });
        const body = $(page.id("#guest-body"));
        body.on("change.devices", ".js-select-all, .js-select", (event) => {
            const box = $(event.currentTarget);
            const pane = box.closest(".tab-pane");
            if (box.hasClass("js-select-all")) {
                pane.find(".js-select:enabled").prop("checked", box.prop("checked"));
            }
            this.syncSelection(pane);
        });
        body.on("click.devices", "[data-guest-action]", (event) => {
            const button = event.currentTarget;
            if (button.disabled || !page.canManageDevices || this.busy || page.batchBusy) return;
            const action = button.dataset.guestAction;
            if (dialogs[action]) this.open(action);
            else this.confirm(action, $(button).closest(".tab-pane").find(".js-select:enabled:checked"));
        });
    }

    syncSelection(pane) {
        const boxes = pane.find(".js-select:enabled");
        const count = boxes.filter(":checked").length;
        const busy = this.busy || this.page.batchBusy;
        pane.find(".js-select-all").prop({
            disabled: busy || !boxes.length,
            checked: count > 0 && count === boxes.length,
            indeterminate: count > 0 && count < boxes.length,
        });
        pane.find("[data-guest-action^=remove-]").prop("disabled", busy || !count);
        pane.find("[data-guest-action=revert-snapshot]").prop("disabled", busy || count !== 1);
    }

    open(kind) {
        const {api, node, instance} = this.page;
        const disks = instance.disks || [];
        const arm = ["aarch64", "arm64"].includes(instance.arch);
        const props = {id: this.page.id("#guest-device-modal")};
        const fail = (_, reason) => this.error(widget, reason);
        if (kind === "disk") {
            props.usedSlots = (bus) => diskSlots(disks, bus);
        } else if (kind === "cdrom") {
            if (!this.admin) return;
            props.listStores = (done) => api.datastores((resp) =>
                done((resp.items || []).filter(item => item.node === node)), fail);
            props.listISOs = (store, done) => api.nodeISOs(node, store, done, fail);
        } else if (kind === "interface") {
            props.allowHostdev = this.admin;
            props.usedSlots = (instance.interfaces || []).map(port =>
                port.addrSlot ? parseInt(port.addrSlot, 16) : Number(port.seq));
            props.listBridges = (done) => {
                if (this.admin) return api.nodeBridges(node, done, fail);
                done(this.page.guestNetworks.map(item => ({name: item.bridge, network: item.name})));
            };
            props.listSRIOV = (done, failed) => api.nodeSRIOV(node, done, failed);
        }
        const widget = new dialogs[kind](props);
        if (kind === "snapshot") {
            const timestamp = new Date().toISOString().slice(0, 19).replace(/[-:]/g, "");
            widget.view.find("[name=name]").val("snapshot-" + timestamp);
        }
        if (kind === "cdrom") {
            widget.setUsedSeqs({driveSeqs: diskSlots(disks, arm ? "scsi" : "ide")});
        }
        if (arm) {
            widget.view.find("[name=bus] option[value=ide], [name=model] option:not([value=virtio])").remove();
        }
        widget.view.find("[name=size]").attr({type: "number", min: 1, required: true});
        widget.view.find(".modal-body").append('<div role="alert" class="alert alert-danger mt-2 mb-0 d-none"></div>');
        widget.onsubmit(({form}) => {
            if (this.busy || !widget.view.find("form")[0].reportValidity()) return false;
            const body = Object.fromEntries(form.map(field => [field.name, field.value]));
            if (kind === "snapshot") {
                body.name = body.name.trim();
                if (!body.name || body.name === "." || body.name === ".." || body.name.includes("/")) {
                    return this.error(widget, I18N.i("invalid snapshot name"));
                }
            } else {
                if (body.type !== "hostdev" && !body.seq) return this.error(widget, I18N.i("no free slots"));
                if (kind === "cdrom" && !body.source) return this.error(widget, I18N.i("select ISO file"));
                if (kind === "interface" && body.type !== "hostdev") {
                    if (!body.source) return this.error(widget, I18N.i("no available networks"));
                    body.network = widget.view.find("[data-bridge-source] option:selected").attr("data-network");
                    delete body.type;
                }
            }
            this.create(kind === "cdrom" ? "disk" : kind, body, widget);
            return false;
        });
        this.page.openModal(this.modal);
    }

    error(widget, reason) {
        widget.view.find("[role=alert]").text(reason).removeClass("d-none");
        return false;
    }

    confirm(action, selected) {
        const {page} = this;
        const revert = action === "revert-snapshot";
        if (!selected.length || (revert && selected.length !== 1)) return;
        if (action === "remove-disk" && !selected.not("[data-media]").length) {
            action = "remove-cdrom";
        }
        const [part, title, hint] = confirmations[action];
        const targets = selected.toArray().map(box => box.value);
        if (targets.some(value => !value || value === "." || value === ".." || value.includes("/"))) return;
        const name = [page.instance.name, targets.join(", ")].filter(Boolean).join(" · ");
        const uuid = page.instance.uuid || page.uuid;
        page.confirm({title, prompt: title, name, hint}, () => {
            if (page.batchBusy || this.busy || !page.canManageDevices) return;
            $(page.id("#guest-body")).find("[data-guest-action], .js-select, .js-select-all").prop("disabled", true);
            page.runBatch({
                run: (target, done, fail) => {
                    const path = [part, target];
                    if (revert) path.push("revert");
                    page.api.guestMutation(page.node, uuid, revert ? "PUT" : "DELETE", path, undefined, done, fail);
                },
            }, targets, 0);
        });
    }

    create(part, body, widget) {
        const {page} = this;
        if (this.busy || page.batchBusy || !page.alive || !page.canManageDevices) return;
        this.busy = true;
        widget.view.find("[name=finish-btn]").prepend('<span class="spinner-border spinner-border-sm mr-1" role="status"></span>');
        widget.view.find("button").prop("disabled", true);
        widget.view.find("[role=alert]").addClass("d-none");
        page.api.guestMutation(page.node, page.instance.uuid || page.uuid, "POST", [part], body, () => {
            this.busy = false;
            if (!page.alive) return;
            widget.hide();
            Alert.success(page.api.tasks, I18N.i("success"));
            page.refresh();
            document.dispatchEvent(new Event("polarstar:stats"));
        }, (_, reason) => {
            this.busy = false;
            if (!page.alive) return;
            widget.view.find(".spinner-border").remove();
            widget.view.find("button").prop("disabled", false);
            this.error(widget, reason);
        });
    }
}
