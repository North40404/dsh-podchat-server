# Pod 中继 · 云端部署（Ubuntu）

> **默认是 HTTP 明文。公网部署必须先看下面的「安全」再动手。**

## ⚠️ 安全（先读这一段）

中继没有内置 TLS，`install.sh` 装出来的是 `0.0.0.0:8800` 的普通 HTTP：
登录、消息、文件、token 全部明文。

| 场景 | 能不能直接用 HTTP |
|---|---|
| 本机 / 局域网 | ✅ 可以 |
| **公网（云服务器）** | ❌ **必须加密** |

公网三种做法（选一个）：

1. **有域名 + 已备案** → Caddy 自动 HTTPS（本目录 `Caddyfile.example`）
2. **有域名但没备案** → 80/443 会被拦：用 8443 + DNS-01 证书，或先走方案 3
3. **没有域名** → Tailscale：设备加入同一 tailnet，App 连 `http://100.x.x.x:8800`
   （加密在 WireGuard 层，安全组可以完全关掉 8800）

不管选哪种，最后都应做到：**中继只监听 `127.0.0.1:8800`，安全组不放行 8800。**

## 一、准备

```bash
# 服务器上装 Node 20
curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash -
sudo apt-get install -y nodejs
node -v        # 应 ≥ v20
```

## 二、上传并安装

本机执行（把 zip 传到服务器）：

```bash
scp pod-relay-server-0.1.0.tar.gz root@<服务器IP>:/root/
```

服务器上执行：

```bash
cd /root
mkdir -p pod-relay-deploy && tar -xzf pod-relay-server-0.1.0.tar.gz -C pod-relay-deploy
cd pod-relay-deploy
sudo bash deploy/install.sh
```

脚本会：

- 把中继装到 `/opt/pod-relay`
- 数据放 `/var/lib/pod-relay`（账号、联系人、漫游、文件都在这里）
- 注册 systemd 服务 `pod-relay` 并立即启动
- 首次启动**自动生成** `relay.json`，里面有随机 `serverPassword`

## 三、加密（公网必做）

### 方案 A：Caddy + 已备案域名（推荐）

```bash
sudo apt-get install -y caddy
sudo cp deploy/Caddyfile.example /etc/caddy/Caddyfile
sudo nano /etc/caddy/Caddyfile       # 改成你的域名
sudo systemctl reload caddy
```

然后把中继改成只监听本机：

```bash
sudo systemctl edit pod-relay
# 在 [Service] 下加：
# ExecStart=
# ExecStart=/usr/bin/node bin/relay.mjs --port 8800 --host 127.0.0.1 --data-dir /var/lib/pod-relay
sudo systemctl restart pod-relay
```

安全组：**关闭 8800**，只放行 443（和 80，供证书续期）。

### 方案 B：没有域名 → Tailscale

```bash
curl -fsSL https://tailscale.com/install.sh | sh
sudo tailscale up
tailscale ip -4                 # 得到 100.x.x.x
```

手机/电脑装 Tailscale 并登录同一账号，App 填 `http://100.x.x.x:8800`，
安全组里**不开放任何端口**。

### 方案 C：域名没备案

80/443 会被运营商/云厂商拦截，两条路：

- 用 `acme.sh` 的 DNS-01 方式申请证书（需要阿里云 RAM 子账号，仅 DNS 权限），
  Caddy 里用 `tls /path/cert.pem /path/key.pem`，监听 **8443**，App 填 `https://域名:8443`
- 或者先按方案 B 用 Tailscale，等备案下来再切

## 四、App 连接

```
App → 设置 → 账号与配对 → 中继
  有 TLS：https://你的域名
  Tailscale：http://100.x.x.x:8800
  局域网：  http://192.168.x.x:8800
  服务器密码：relay.json 里的 serverPassword
  账号 / 密码：自己起（注册新账号）
```

## 五、常用运维

```bash
sudo systemctl status pod-relay     # 状态
sudo systemctl restart pod-relay    # 重启
journalctl -u pod-relay -f          # 实时日志
sudo cat /opt/pod-relay/relay.json  # 配置（含 serverPassword）
ls /var/lib/pod-relay               # 数据目录
```

备份：直接打包 `/var/lib/pod-relay`。

更新版本：覆盖 `/opt/pod-relay/bin` 与 `src`，然后 `sudo systemctl restart pod-relay`。

## 六、其他底线

- `serverPassword` 是注册门槛，公网部署**不要留空**
- 中继数据目录含全部漫游与文件，注意服务器备份/快照权限
- 不要把 `.env` / `relay.json` / 证书私钥提交到仓库

## 七、迁移旧数据（可选）

本机中继上的旧账号可以用 `POST /export` 导出，再在新中继 `POST /import` 导入；
选择重新注册则不需要。
