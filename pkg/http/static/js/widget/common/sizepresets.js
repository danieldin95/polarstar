import {I18N} from "../../lib/i18n.js";

const sizes = {
    memory: [0.5, 1, 2, 4, 8, 16, 32, 64],
    disk: [10, 20, 50, 128, 512],
};

// The editable field remains the source of truth for custom and cloned sizes.
export function bindSizePresets(input, kind, unit) {
    const target = input.parent().is(".input-group") ? input.parent() : input;
    const group = $('<div class="size-presets mt-1" role="group">')
        .attr("data-presets", kind)
        .attr("aria-label", I18N.i(kind === "memory" ? "memory" : "disk size") + " (GiB)");
    target.next(".size-presets").remove();
    group.insertAfter(target);
    for (const size of sizes[kind]) {
        $('<button type="button" class="btn btn-sm px-1 py-0">')
            .text(size).attr("data-gib", size).attr({"aria-label": size + " GiB", title: size + " GiB"})
            .on("click", () => {
                if (unit) unit.val("GiB");
                input.val(size).trigger("input").trigger("change");
            }).appendTo(group);
    }
    const sync = () => {
        const value = unit && unit.val() !== "GiB" ? null : Number(input.val());
        group.children().each((_, button) => {
            const active = Number(button.dataset.gib) === value;
            $(button).attr("aria-pressed", String(active))
                .toggleClass("btn-outline-primary", active).toggleClass("btn-outline-secondary", !active);
        });
    };
    input.add(unit || []).off(".sizePresets").on("input.sizePresets change.sizePresets", sync);
    sync();
}
