import { defineConfig } from 'tsdown'

export default defineConfig({
  entry: 'src/client/index.ts',
  format: ['cjs'],
  platform: 'browser',
  target: 'es2022',
  outDir: 'client',
  clean: true,
  fixedExtension: false,
  dts: false,
  sourcemap: true,
  define: {
    'process.env.NODE_ENV': '"production"',
  },
  external: [
    // react/jsx-runtime 必须一起外部化：漏掉它会把开发依赖里的 React 18 jsx-runtime
    // 整段打包进产物，生成旧版 element（宿主 React 19 会报 #525）并读取已删除的
    // __SECRET_INTERNALS...ReactCurrentOwner，导致客户端模块 import 直接失败。
    'react',
    'react/jsx-runtime',
    'react/jsx-dev-runtime',
    'react-dom',
    'react-dom/client',
    '@deepseek-ai/dsh-client-connection',
    '@deepseek-ai/dsh-client-runtime',
    '@deepseek-ai/dsh-client-locale',
    '@deepseek-ai/dsh-client-ui-slots',
  ],
})
