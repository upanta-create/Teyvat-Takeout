# Cloud & Technical Support Runbook — Teyvat Takeout (AWS EKS + MERN)

> Operational troubleshooting guide for **Cloud Support** and **Technical Support Engineers** supporting the Teyvat Takeout platform across AWS EKS, Application Load Balancer (ALB), MongoDB, Redis, and React SPAs.

---

## 1. Request Flow & Triage Layers

```text
Client Browser (HTTPS)
  │
  ▼
AWS ALB Ingress (/ -> frontend, /admin -> admin, /api & /images -> backend)
  │
  ▼
Kubernetes Service (ClusterIP) ──► Pod Readiness Probe (/ready)
  │
  ▼
Express Backend (:4000) ──► X-Request-Id header + Winston JSON logs
  ├──► Redis Cache (6379) [Fail-open: degrades gracefully to MongoDB]
  └──► MongoDB (27017 / Atlas) [Required: /ready returns 503 if down]
```

Always isolate incidents **top-down** or **bottom-up** using the `X-Request-Id` response header returned by every API call.

---

## 2. Quick Health & Dependency Diagnostics

| Check | Command / Endpoint | Healthy Signal |
|-------|-------------------|----------------|
| Liveness | `curl -i https://<host>/healthz` | `200 OK`, `status: "healthy"`, `uptimeSeconds` |
| Readiness & Dependencies | `curl -i https://<host>/ready` | `200 OK`, `database.status: "connected"`, `cache.status: "connected"` |
| Prometheus Metrics | `curl -s https://<host>/metrics \| head -n 40` | `http_requests_total`, `teyvat_redis_cache_hits_total` |
| EKS Pods & Restarts | `kubectl get pods -n teyvat-takeout -o wide` | `READY 1/1`, `STATUS Running`, `RESTARTS 0` |
| Service Endpoints | `kubectl get endpoints -n teyvat-takeout` | Non-empty Pod IPs on `:4000` and `:80` |
| Ingress / ALB Target Health | `kubectl describe ingress -n teyvat-takeout` | Valid ALB DNS + healthy `/healthz` targets |

---

## 3. Common Cloud & Technical Support Incident Playbooks

### Incident A: Users Report `502 Bad Gateway` or `504 Gateway Timeout`
1. **Check ALB & Target Group health**:
   ```bash
   kubectl describe ingress -n teyvat-takeout
   aws elbv2 describe-target-health --target-group-arn <tg-arn>
   ```
2. **Verify Pod Readiness (`/ready`)**:
   - If `/ready` returns `503` with `database.status: "disconnected"`, Kubernetes removes the pod from Service endpoints (causing `502/503` if all pods fail).
   - Check `MONGO_URL` secret, MongoDB Atlas IP allowlist / VPC peering, or EKS Security Group egress on port `27017`.
3. **Check `504` / SSE Stream Disconnects**:
   - Real-time order tracking (`GET /api/order/track/:orderId`) keeps an open Server-Sent Events stream with 30s `: heartbeat` frames.
   - Ensure ALB `idle_timeout.timeout_seconds=120` is applied via `values-prod.yaml` (`alb.ingress.kubernetes.io/load-balancer-attributes`).

### Incident B: Pod Stuck in `CrashLoopBackOff` or `OOMKilled`
1. Inspect exit code & previous container logs:
   ```bash
   kubectl describe pod <pod-name> -n teyvat-takeout
   kubectl logs <pod-name> -n teyvat-takeout --previous --tail=100
   ```
2. **If `Exit Code 137` (`OOMKilled`)**:
   - Check Grafana `nodejs_heap_used_bytes` / container memory vs `values-prod.yaml` limits (`1Gi` backend).
   - Confirm HPA is scaling (`kubectl get hpa -n teyvat-takeout`).
3. **If `Exit Code 1` on startup**:
   - Verify ConfigMap & Secret keys (`JWT_SECRET`, `MONGO_URL`) exist in namespace `teyvat-takeout`.

### Incident C: Slow Menu Loading / High MongoDB CPU
1. Check `/ready` -> `dependencies.cache`:
   - If `status: "degraded"` (`mode: "fail-open"`), the API stays online, but every `/api/food/list` call hits MongoDB.
2. Check cache hit ratio in Prometheus:
   ```promql
   rate(teyvat_redis_cache_hits_total[5m]) /
   (rate(teyvat_redis_cache_hits_total[5m]) + rate(teyvat_redis_cache_misses_total[5m]))
   ```
3. Verify Redis pod and service DNS:
   ```bash
   kubectl exec -it deploy/teyvat-takeout-redis -n teyvat-takeout -- redis-cli ping
   ```

### Incident D: Customer Reports Checkout / `429` / Auth Errors
1. Ask customer for the `X-Request-Id` response header or approximate timestamp + email.
2. Search structured Winston JSON logs:
   ```bash
   kubectl logs -l app.kubernetes.io/component=backend -n teyvat-takeout --since=30m | grep "<request-id>"
   ```
3. **If `429 Too Many Requests`**:
   - Tiered rate limits protect endpoints (`10` auth / `30` order / `200` public / `150` admin per 15 min). Check `Retry-After` header and verify whether a shared NAT/proxy IP is triggering per-IP limits.
4. **If Stripe Checkout fails**:
   - Verify `STRIPE_SECRET_KEY` is not a placeholder (`sk_test_placeholder...`) and `FRONTEND_URL` matches the public Ingress domain so `success_url` / `cancel_url` redirects resolve.

### Incident E: Rollback a Faulty Deployment
```bash
helm history teyvat-takeout -n teyvat-takeout
helm rollback teyvat-takeout <previous-revision> -n teyvat-takeout --wait
```
