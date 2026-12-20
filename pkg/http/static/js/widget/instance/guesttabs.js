// Keep the selection on this history entry across redraws and browser reloads.
// Opening another guest or a fresh link should still show its default tab.
export function bindGuestTabs(tabList, uuid, node = "") {
    const tabs = tabList.find('[role="tab"]');
    const saved = window.history.state?.guestTab;
    if (saved && saved.uuid === uuid && saved.node === node) {
        tabs.filter((_, tab) => tab.id === saved.id).tab("show");
    }
    tabs.on("show.bs.tab", (event) => {
        const guestTab = {node, uuid, id: event.currentTarget.id};
        window.history.replaceState({...window.history.state, guestTab}, "");
    });
}
