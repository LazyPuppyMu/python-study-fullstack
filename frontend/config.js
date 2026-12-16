/* 同源部署默认配置：自动将 API 基地址绑定到当前访问域名或公网 IP */
window.__PYKE_CONFIG__ = {
  apiBaseUrl: (window.location && /^https?:$/.test(window.location.protocol))
    ? window.location.origin
    : 'http://127.0.0.1:8010',
  allowCustomApiBase: true,
};
