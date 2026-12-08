import { classifyPageUrl } from "../core/extractors.ts";
import type { ContentCommand } from "../core/types.ts";
import { handleCloseBenignPopups, handleWaitReady } from "./domPrimitives.ts";
import {
  handleApplyInternalFlags, handleCancelAndReshipOrder, handleCancelUnpickedWaybill,
  handlePrepareDispatchGroup, handleScrapeOnlinePostPending, handleScrapeShippedWaybills,
  handleSelectCarrier, handleSwitchOnlinePostTab, handleVerifyAndSubmitDispatch, runFourGatesSnapshot,
} from "./onlinePost.ts";
import {
  handleAuditShopSwitches, handleAutoFixShopSwitches, handleCapGoodsStockDownward, handleFillNewAddressModal,
  handleFillPriceInquiry, handleFocusAddressSubtab, handleQueryAftersalesByOrders, handleScrapeAddressBook,
  handleScrapeAftersalesDom, handleScrapeGoodsStock, handleScrapeOrdersDom, handleScrapeParcelCenterDom,
  handleScrapeShippingBillsDom,
} from "./scrapers.ts";

type ContentHandler<T extends ContentCommand["type"]> = (msg: Extract<ContentCommand, { type: T }>) => Promise<unknown> | unknown;

const CONTENT_HANDLERS: { [K in ContentCommand["type"]]: ContentHandler<K> } = {
  COPILOT_PING: () => ({ pageKind: classifyPageUrl(location.href), url: location.href }),
  COPILOT_WAIT_READY: (m) => handleWaitReady(m.payload),
  P0_CLOSE_BENIGN_POPUPS: () => handleCloseBenignPopups(),
  P0_SELECT_CARRIER: (m) => handleSelectCarrier(m.payload.carrierName),
  P0_SWITCH_ONLINE_POST_TAB: (m) => handleSwitchOnlinePostTab(m.payload.tab),
  P0_PREPARE_DISPATCH_GROUP: (m) => handlePrepareDispatchGroup(m.payload),
  P0_RUN_FOUR_GATES: (m) => runFourGatesSnapshot(m.payload),
  P0_VERIFY_AND_SUBMIT_DISPATCH: (m) => handleVerifyAndSubmitDispatch(m.payload),
  P0_SCRAPE_SHIPPED_WAYBILLS: (m) => handleScrapeShippedWaybills(m.payload),
  P0_SCRAPE_ONLINE_POST_PENDING: (m) => handleScrapeOnlinePostPending(m.payload),
  P0_CANCEL_UNPICKED_WAYBILL: (m) => handleCancelUnpickedWaybill(m.payload),
  P0_CANCEL_AND_RESHIP_ORDER: (m) => handleCancelAndReshipOrder(m.payload),
  P1_APPLY_INTERNAL_FLAGS: (m) => handleApplyInternalFlags(m.payload),
  P1_CAP_GOODS_STOCK_DOWNWARD: (m) => handleCapGoodsStockDownward(m.payload),
  P0_SCRAPE_ORDERS_DOM: (m) => handleScrapeOrdersDom(m.payload),
  P0_SCRAPE_AFTERSALES_DOM: (m) => handleScrapeAftersalesDom(m.payload),
  P0_QUERY_AFTERSALES_BY_ORDERS: (m) => handleQueryAftersalesByOrders(m.payload),
  P0_SCRAPE_PARCEL_CENTER_DOM: (m) => handleScrapeParcelCenterDom(m.payload),
  P0_SCRAPE_SHIPPING_BILLS_DOM: (m) => handleScrapeShippingBillsDom(m.payload),
  P1_AUDIT_SHOP_SWITCHES: () => handleAuditShopSwitches(),
  P1_AUTO_FIX_SHOP_SWITCHES: () => handleAutoFixShopSwitches(),
  P1_FOCUS_ADDRESS_SUBTAB: (m) => handleFocusAddressSubtab(m.payload.tabLabel),
  P1_SCRAPE_GOODS_STOCK: (m) => handleScrapeGoodsStock(m.payload),
  P1_SCRAPE_ADDRESS_BOOK: (m) => handleScrapeAddressBook(m.payload),
  P1_FILL_NEW_ADDRESS_MODAL: (m) => handleFillNewAddressModal(m.payload),
  P1_FILL_PRICE_INQUIRY: (m) => handleFillPriceInquiry(m.payload),
};

if (typeof chrome !== "undefined" && chrome.runtime?.onMessage) {
  chrome.runtime.onMessage.addListener((msg: ContentCommand, _sender, sendResponse) => {
    if (!msg || typeof msg.type !== "string") return false;
    (async () => {
      try {
        const handler = CONTENT_HANDLERS[msg.type] as ((m: ContentCommand) => Promise<unknown> | unknown) | undefined;
        if (!handler) return sendResponse({ ok: false, error: "不支持的页面桥接指令" });
        sendResponse({ ok: true, data: await handler(msg) });
      } catch (err) {
        sendResponse({ ok: false, error: err instanceof Error ? err.message : String(err) });
      }
    })();
    return true;
  });
}
