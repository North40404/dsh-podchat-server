#!/usr/bin/env bash
# Pod 中继一键安装（Ubuntu 22.04 / 24.04）
# 用法：解压后在解压目录里执行  sudo bash deploy/install.sh
set -euo pipefail

APP_DIR="/opt/pod-relay"
DATA_DIR="/var/lib/pod-relay"
PORT="8800"

# 1. Node 检查
if ! command -v node >/dev/null 2>&1; then
  echo "未找到 node。先装 Node 20："
  echo "  curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash -"
  echo "  sudo apt-get install -y nodejs"
  exit 1
fi
NODE_MAJOR="$(node -p "process.versions.node.split('.')[0]")"
if [ "$NODE_MAJOR" -lt 20 ]; then
  echo "Node 版本过低：$(node -v)，需要 20 及以上"
  exit 1
fi

# 2. 目录与文件
sudo mkdir -p "$APP_DIR" "$DATA_DIR"
sudo cp -r bin src package.json README.md relay.example.json "$APP_DIR"/
sudo mkdir -p "$APP_DIR/deploy"
sudo cp deploy/pod-relay.service /etc/systemd/system/pod-relay.service

# 3. 服务
sudo systemctl daemon-reload
sudo systemctl enable --now pod-relay
sleep 2

echo
echo "===== 服务状态 ====="
sudo systemctl --no-pager status pod-relay | head -n 12 || true

echo
echo "===== 首次启动生成的配置（含 serverPassword）====="
CONFIG_FILE="$APP_DIR/relay.json"
if [ -f "$CONFIG_FILE" ]; then
  sudo cat "$CONFIG_FILE"
else
  echo "还没生成？看日志：journalctl -u pod-relay -n 50 --no-pager"
fi

echo
echo "===== 接下来 ====="
echo "1) 如果是阿里云/腾讯云：到控制台安全组放行 TCP $PORT"
echo "2) 本机防火墙（如启用 ufw）：sudo ufw allow $PORT/tcp"
echo "3) App 里填地址：http://<你的公网IP>:$PORT"
echo "4) 首次注册用上面配置里的 serverPassword"
