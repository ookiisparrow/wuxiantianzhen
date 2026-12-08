import { AppError, ERROR_CODES } from "@wxtz/shared";
import { loginOrMergeUser } from "../../kit/auth.ts";
import { getTypedConfig } from "../../kit/config.ts";
import { sanitizeUserForClient } from "../../kit/crypto.ts";
import { optionalString } from "../../kit/parse.ts";
import type { RouteMap } from "./types.ts";

export const routes: RouteMap = {
  "auth.login": async ({ ctx, now }, payload) => {
    if (!ctx.app || !ctx.openid) throw new AppError(ERROR_CODES.FORBIDDEN, "Missing MiniProgram context");
    const phoneCode = optionalString(payload.phoneCode, "phoneCode");
    const rawPhone = optionalString(payload.phone, "phone");
    const isUntrustedSource =
      ctx.invocationSource === "mp_client" ||
      ctx.invocationSource === "http_gateway" ||
      (process.env.NODE_ENV === "production" && ctx.invocationSource !== "internal");

    let verifiedPhone: string | undefined;
    let phoneVerifiedByWeChat = false;
    if (phoneCode) {
      if (!ctx.ports.identity) throw new AppError(ERROR_CODES.FORBIDDEN, "未配置微信手机号换取通道，无法完成登录");
      try {
        verifiedPhone = (await ctx.ports.identity.resolvePhoneByCode({ app: ctx.app, code: phoneCode })).phone;
        phoneVerifiedByWeChat = true;
      } catch {
        throw new AppError(ERROR_CODES.FORBIDDEN, "微信手机号授权凭证无效或已过期，请重新授权");
      }
    } else if (rawPhone) {
      if (isUntrustedSource && ctx.allowPlaintextPhoneLogin !== true) {
        throw new AppError(ERROR_CODES.FORBIDDEN, "生产登录必须使用微信 getPhoneNumber 授权 code 换取手机号，禁止直接提交明文手机号");
      }
      verifiedPhone = rawPhone;
    }

    const migration = await getTypedConfig(ctx.db, "authMigration");
    const trustedForRebind = phoneVerifiedByWeChat || !isUntrustedSource;
    const res = await loginOrMergeUser(ctx.db, {
      app: ctx.app, openid: ctx.openid, phone: verifiedPhone,
      unionid: ctx.unionid,
      nickname: optionalString(payload.nickname, "nickname"),
      allowOpenidRebind: trustedForRebind && migration.allowOpenidRebind === true,
      allowUnionidRebind: trustedForRebind && migration.allowUnionidRebind === true,
      nowUtcMs: now,
    });
    return { ...res, user: sanitizeUserForClient(res.user) };
  },
};
