export function hideModal(modal) {
    if (modal.length === 0) {
        return;
    }
    const instance = modal.data("bs.modal");
    if (instance && instance._isTransitioning) {
        // Bootstrap 4 ignores hide() during the opening transition.
        if (instance._isShown) {
            modal.off("shown.bs.modal.dismiss").one("shown.bs.modal.dismiss", () => modal.modal("hide"));
        }
        return;
    }
    modal.modal("hide");
}

// Keep the modal in the DOM until Bootstrap finishes removing its backdrop.
export function afterModalHidden(modal, callback) {
    if (modal.hasClass("show") || modal.data("bs.modal")?._isTransitioning) {
        modal.one("hidden.bs.modal", callback);
    } else {
        callback();
    }
}
