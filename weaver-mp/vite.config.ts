import { defineConfig } from "vite";
import uni from "@dcloudio/vite-plugin-uni";

// https://vitejs.dev/config/
// 只有 H5 需要打成一个 JS，方便再内联成单文件；小程序构建不能开 inlineDynamicImports。
const isH5 = process.env.UNI_PLATFORM === "h5";

export default defineConfig({
  base: "./",
  plugins: [uni()],
  build: isH5
    ? {
        rollupOptions: {
          output: {
            inlineDynamicImports: true,
          },
        },
      }
    : {},
  server: {
    host: "0.0.0.0",
    port: 43181,
    strictPort: true,
  },
});
