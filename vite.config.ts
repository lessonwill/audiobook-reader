import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

export default defineConfig({
  plugins: [react()],
  base: './',
  // 内网机器常按主机名访问，Vite 默认只放行 localhost / IP
  server: { host: true, port: 5180, allowedHosts: ['.molex.com'] },
  preview: { host: true, port: 5180, allowedHosts: ['.molex.com'] },
  build: { target: 'es2020' },
})
