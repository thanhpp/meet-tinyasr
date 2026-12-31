// Persist false so reload clears any prior openPanelOnActionClick=true and lets action.onClicked fire.
chrome.sidePanel
  .setPanelBehavior({ openPanelOnActionClick: false })
  .catch((err) => console.error("sidePanel.setPanelBehavior failed:", err));

chrome.action.onClicked.addListener((tab) => {
  if (tab?.windowId === undefined) return;
  chrome.sidePanel
    .open({ windowId: tab.windowId })
    .catch((err) => console.error("sidePanel.open failed:", err));
});
