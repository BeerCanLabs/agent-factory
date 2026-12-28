#!/bin/bash
# gatekeeper-egress host: joins the ECS cluster, then forwards and source-NATs the private service subnets out of the
# public interface (device 1). Applied at boot and every 20 seconds by factory-egress-nat.timer.
set -euo pipefail
cat >>/etc/ecs/ecs.config <<CFG
ECS_CLUSTER=${cluster}
ECS_INSTANCE_ATTRIBUTES={"factory.role":"gatekeeper-egress"}
ECS_ENABLE_TASK_IAM_ROLE=true
ECS_AWSVPC_BLOCK_IMDS=true
CFG
cat >/usr/local/sbin/factory-egress-nat.sh <<'SH'
#!/bin/bash
set -euo pipefail
T=$(curl -sfX PUT http://169.254.169.254/latest/api/token -H 'X-aws-ec2-metadata-token-ttl-seconds: 300')
md() { curl -sf -H "X-aws-ec2-metadata-token: $T" "http://169.254.169.254/latest/meta-data/$1"; }
ifname() { ip -o link | awk -v m="$1" 'tolower($0) ~ m {sub(":","",$2); print $2; exit}'; }
PRIV=""; PUB=""
for _ in $(seq 1 60); do
  for mac in $(md network/interfaces/macs/ | tr -d /); do
    case "$(md network/interfaces/macs/$mac/device-number)" in
      0) PRIV=$(ifname "$mac") ;;
      1) PUB=$(ifname "$mac") ;;
    esac
  done
  [ -n "$PRIV" ] && [ -n "$PUB" ] && ip -4 addr show dev "$PUB" | grep -q inet && break
  sleep 2
done
[ -n "$PUB" ] || { echo "no public interface" >&2; exit 1; }
sysctl -qw net.ipv4.ip_forward=1 net.ipv4.conf.all.rp_filter=2 net.ipv4.conf.default.rp_filter=2
ip route replace ${vpc_cidr} via ${private_gw} dev "$PRIV"
ip route replace default via ${public_gw} dev "$PUB" metric 1
iptables -t nat -C POSTROUTING -s ${vpc_cidr} -o "$PUB" -j MASQUERADE 2>/dev/null || iptables -t nat -A POSTROUTING -s ${vpc_cidr} -o "$PUB" -j MASQUERADE
iptables -C FORWARD -i "$PRIV" -o "$PUB" -s ${vpc_cidr} -j ACCEPT 2>/dev/null || iptables -I FORWARD -i "$PRIV" -o "$PUB" -s ${vpc_cidr} -j ACCEPT
iptables -C FORWARD -i "$PUB" -o "$PRIV" -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT 2>/dev/null || iptables -I FORWARD -i "$PUB" -o "$PRIV" -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT
SH
chmod 755 /usr/local/sbin/factory-egress-nat.sh
cat >/etc/systemd/system/factory-egress-nat.service <<'UNIT'
[Unit]
Description=factory gatekeeper-egress forwarding and NAT
After=network-online.target
Wants=network-online.target
Before=ecs.service
[Service]
# No RemainAfterExit: the timer below runs it again. On a current Amazon Linux 2023 AMI, systemd-networkd reconfigures
# the interfaces after boot (ec2-net-utils, and when ECS attaches a task ENI) and drops the routes set here, so the
# ECS agent lost its path to the ecs-a/ecs-t endpoints and the host never joined the cluster. Every step is idempotent.
Type=oneshot
ExecStart=/usr/local/sbin/factory-egress-nat.sh
UNIT
cat >/etc/systemd/system/factory-egress-nat.timer <<'UNIT'
[Unit]
Description=re-assert the gatekeeper-egress routes and NAT
[Timer]
OnBootSec=0
OnUnitInactiveSec=20s
AccuracySec=1s
[Install]
WantedBy=timers.target
UNIT
systemctl daemon-reload
systemctl enable --now factory-egress-nat.timer
