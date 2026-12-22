export const osFamilyOptions = `
    <option value="unknown">unknown</option>
    <option value="linux">Linux</option>
    <option value="ubuntu">Ubuntu</option>
    <option value="debian">Debian</option>
    <option value="centos">CentOS</option>
    <option value="rocky">Rocky Linux</option>
    <option value="almalinux">AlmaLinux</option>
    <option value="rhel">Red Hat Enterprise Linux</option>
    <option value="fedora">Fedora</option>
    <option value="opensuse">openSUSE</option>
    <option value="windows">Windows</option>
    <option value="other">Other</option>`;

export function selectOSFamily(select, value) {
    select.find("[data-original-os]").remove();
    const family = String(value || "").trim() || "unknown";
    // Preserve legacy family names when cloning a template or using an image.
    if (select.val(family).val() === null) {
        select.append($("<option data-original-os>").val(family).text(family)).val(family);
    }
}
