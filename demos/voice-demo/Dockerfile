FROM nginx:1.27-alpine

# 自签证书：让局域网页面可用 HTTPS（浏览器才允许使用麦克风）
RUN apk add --no-cache openssl \
    && mkdir -p /etc/nginx/certs \
    && openssl req -x509 -nodes -newkey rsa:2048 -days 3650 \
        -keyout /etc/nginx/certs/rtc.key \
        -out /etc/nginx/certs/rtc.crt \
        -subj "/C=CN/ST=Hunan/L=Changsha/O=WebRTC-Demo/CN=localhost"

# 启动时用环境变量渲染 nginx 配置；只替换 RTC_* 变量，保留 nginx 自身变量
ENV RTC_BACKEND=127.0.0.1:8088 \
    RTC_HTTP_PORT=8098 \
    RTC_HTTPS_PORT=8443 \
    NGINX_ENVSUBST_FILTER=^RTC_

COPY deploy/nginx.conf.template /etc/nginx/templates/default.conf.template
COPY web/ /usr/share/nginx/html/

EXPOSE 8098 8443

HEALTHCHECK --interval=30s --timeout=5s --retries=3 \
    CMD wget -q -O /dev/null "http://127.0.0.1:${RTC_HTTP_PORT}/healthz" || exit 1
