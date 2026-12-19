export function evalInPage(fnExpr: string, argExpr?: string): string {
  return argExpr !== undefined ? `page.evaluate(${fnExpr}, ${argExpr})` : `page.evaluate(${fnExpr})`;
}

export function evalPing(): string {
  return evalInPage("() => 1");
}

export function evalLocationHref(): string {
  return evalInPage("() => location.href");
}

export function evalLocationProtocol(): string {
  return evalInPage('() => String(location.protocol || "")');
}

export function evalIsOnlinePostUrl(): string {
  return evalInPage('() => (location.href || "").includes("/logistics/online-post")');
}

export function evalWaitDomReady(): string {
  return evalInPage(
    'async () => { const d = Date.now() + 2500; while (document.readyState === "loading" && Date.now() < d) await new Promise((r) => setTimeout(r, 60)); }',
  );
}

export function evalCheckPageRiskDom(domHelpersJs: string): string {
  return evalInPage(`() => { ${domHelpersJs} return checkPageRiskDom(); }`);
}

export function evalCheckPageRiskDomWithVc(domHelpersJs: string): string {
  return evalInPage(`() => {
  ${domHelpersJs}
  const risk = checkPageRiskDom();
  return { ...risk, vcActive: isVcDomActive() };
}`);
}

export function evalCheckLoginAndVc(
  domHelpersJs: string,
  loginUrlReSource: string,
  fields: { auth: string; captcha: string } = { auth: "authRedirected", captcha: "captchaDetected" },
): string {
  return evalInPage(
    `() => { ${domHelpersJs} return { ${fields.auth}: ${loginUrlReSource}.test(String(location.href || "")), ${fields.captcha}: isVcDomActive() }; }`,
  );
}

export function evalRatePeek(inPageRiskJs: string, urlArgExpr: string): string {
  return evalInPage(
    `(u) => {
      ${inPageRiskJs}
      return _peekNetRateWaitMs(u);
    }`,
    urlArgExpr,
  );
}

export function evalSafeFetchJson(inPageRiskJs: string, argExpr: string): string {
  return evalInPage(
    `async ({ u, i, t, a }) => {
    ${inPageRiskJs}
    return await safeFetchJson(u, i, t, false, a);
  }`,
    argExpr,
  );
}

export function evalForensicsDrain(drainExpr: string): string {
  return evalInPage(`() => {
      ${drainExpr}
      const log = rawLog.slice(-60);
      const deltaTimestamps = Array.isArray(d?.timestamps) ? d.timestamps.slice(-60) : [];
      const deltaHeavyTimestamps = Array.isArray(d?.heavyTimestamps) ? d.heavyTimestamps.slice(-60) : [];
      if (d) { d.timestamps = []; d.heavyTimestamps = []; }
      const lastRisk = [...log].reverse().find((r) => r && (r.riskKind === "captcha" || r.riskKind === "auth_expired")) || null;
      return {
        flightLog: log,
        rateDelta: { timestamps: deltaTimestamps, heavyTimestamps: deltaHeavyTimestamps },
        pageUrl: String(location.href || ""), triggerPath: lastRisk?.path ? String(lastRisk.path) : "", verifyType: lastRisk?.verifyType ? String(lastRisk.verifyType) : "",
      };
    }`);
}

export function evalSnippetResult(snippetExpr: string): string {
  return evalInPage(`() => ${snippetExpr}`);
}
