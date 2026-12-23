// The prefix, tab keys and templates are static. Resource data is supplied
// to the page compiler after the navigation and matching panes are built.
export function detailTabs(prefix, tabs) {
    return `<div class="card-tab">
        <ul class="nav nav-pills justify-content-start pb-1 card-header" id="${prefix}-detail-tabs" role="tablist">
            ${tabs.map(([key, , label], i) => `
            <li class="nav-item" role="presentation">
                <a class="nav-link${i === 0 ? " active" : ""}" id="${prefix}-${key}-tab" data-toggle="pill"
                   href="#${prefix}-${key}-pane" role="tab" aria-controls="${prefix}-${key}-pane" aria-selected="${i === 0}">
                    {{'${label || key}' | i}}
                </a>
            </li>`).join("")}
        </ul>
        <div class="tab-content" id="${prefix}-detail-content">
            ${tabs.map(([key, content], i) => `
            <section class="tab-pane${i === 0 ? " show active" : ""}" id="${prefix}-${key}-pane" role="tabpanel"
                     aria-labelledby="${prefix}-${key}-tab">${content}</section>`).join("")}
        </div>
    </div>`;
}

// Keep the selection on this history entry across redraws and browser reloads.
// Opening another resource or a fresh link should still show its default tab.
export function bindDetailTabs(tabList) {
    const tabs = tabList.find('[role="tab"]');
    tabList.next(".tab-content").find("[data-detail-tab]").on("click", event => {
        tabs.filter((_, tab) => tab.id === event.currentTarget.dataset.detailTab).tab("show").trigger("focus");
    });
    const route = window.location.hash;
    const saved = window.history.state?.detailTab;
    if (saved?.route === route) {
        tabs.filter((_, tab) => tab.id === saved.id).tab("show");
    }
    tabs.on("show.bs.tab", (event) => {
        const detailTab = {route, id: event.currentTarget.id};
        window.history.replaceState({...window.history.state, detailTab}, "");
    });
}
