# Checkout, one quarter on

The new checkout went to everyone on 14 September. Orders are up **23%** on the quarter, refunds are down, and the slowest page is now the one that picks a shipping rate. The numbers below are from the `orders` table and the browser's own timings.

```stats
{"title": "The quarter at a glance", "subtitle": "14 September to 22 December", "tiles": [{"label": "Orders a day", "value": "512", "delta": "+23%", "spark": [299, 317, 346, 361, 363, 375, 398, 407, 426, 433, 449, 452, 466, 489, 499]}, {"label": "Refund rate", "value": "1.8%", "delta": "-0.6 pts", "good": "down", "spark": [2.4, 2.5, 2.3, 2.2, 2.2, 2.0, 1.9, 1.8]}, {"label": "Slowest page, 95th percentile", "value": "2.4 s", "delta": "+310 ms", "good": "down", "note": "shipping rates"}, {"label": "Support replies", "value": "1,204", "delta": "0%", "note": "same as before"}]}
```

## Orders

```chart
{"type": "line", "title": "Orders a day", "subtitle": "Web and app", "x": ["2026-09-14", "2026-09-15", "2026-09-16", "2026-09-17", "2026-09-18", "2026-09-19", "2026-09-20", "2026-09-21", "2026-09-22", "2026-09-23", "2026-09-24", "2026-09-25", "2026-09-26", "2026-09-27", "2026-09-28", "2026-09-29", "2026-09-30", "2026-10-01", "2026-10-02", "2026-10-03", "2026-10-04", "2026-10-05", "2026-10-06", "2026-10-07", "2026-10-08", "2026-10-09", "2026-10-10", "2026-10-11", "2026-10-12", "2026-10-13", "2026-10-14", "2026-10-15", "2026-10-16", "2026-10-17", "2026-10-18", "2026-10-19", "2026-10-20", "2026-10-21", "2026-10-22", "2026-10-23", "2026-10-24", "2026-10-25", "2026-10-26", "2026-10-27", "2026-10-28", "2026-10-29", "2026-10-30", "2026-10-31", "2026-11-01", "2026-11-02", "2026-11-03", "2026-11-04", "2026-11-05", "2026-11-06", "2026-11-07", "2026-11-08", "2026-11-09", "2026-11-10", "2026-11-11", "2026-11-12", "2026-11-13", "2026-11-14", "2026-11-15", "2026-11-16", "2026-11-17", "2026-11-18", "2026-11-19", "2026-11-20", "2026-11-21", "2026-11-22", "2026-11-23", "2026-11-24", "2026-11-25", "2026-11-26", "2026-11-27", "2026-11-28", "2026-11-29", "2026-11-30", "2026-12-01", "2026-12-02", "2026-12-03", "2026-12-04", "2026-12-05", "2026-12-06", "2026-12-07", "2026-12-08", "2026-12-09", "2026-12-10", "2026-12-11", "2026-12-12", "2026-12-13", "2026-12-14", "2026-12-15", "2026-12-16", "2026-12-17", "2026-12-18", "2026-12-19", "2026-12-20", "2026-12-21", "2026-12-22"], "series": [{"name": "Web", "values": [185, 216, 224, 208, 192, 175, 183, 197, 218, 231, 220, 194, 183, 195, 215, 226, 230, 224, 203, 197, 200, 224, 240, 236, 234, 218, 202, 211, 225, 247, 247, 236, 225, 215, 213, 232, 259, 264, 245, 224, 218, 222, 247, 264, 274, 259, 229, 228, 237, 252, 275, 275, 265, 241, 231, 244, 264, 277, 283, 278, 259, 239, 243, 268, 286, 297, 283, 268, 253, 248, 278, 301, 303, 293, 269, 259, 260, 280, 308, 314, 296, 277, 272, 277, 289, 307, 318, 305, 291, 277, 286, 303, 312, 329, 320, 296, 287, 288, 309, 324]}, {"name": "App", "values": [114, 132, 138, 128, 117, 107, 112, 120, 133, 142, 135, 119, 112, 120, 131, 138, 141, 138, 125, 120, 122, 137, 147, 144, 144, 134, 124, 129, 138, 151, 151, 145, 138, 131, 131, 143, 159, 162, 150, 138, 134, 136, 151, 161, 168, 159, 141, 140, 145, 155, 168, 169, 163, 147, 141, 150, 162, 170, 173, 171, 158, 146, 149, 165, 175, 182, 173, 164, 155, 152, 171, 185, 185, 180, 165, 159, 159, 172, 189, 193, 182, 169, 167, 170, 177, 188, 195, 187, 178, 169, 176, 186, 191, 201, 196, 182, 176, 177, 190, 198]}]}
```

Mondays are the best day. The dip in week seven is the outage of 28 October.

```chart
{"type": "area", "stacked": true, "title": "Revenue by region", "unit": "$", "x": ["2026-10-05", "2026-10-12", "2026-10-19", "2026-10-26", "2026-11-02", "2026-11-09", "2026-11-16", "2026-11-23", "2026-11-30", "2026-12-07", "2026-12-14", "2026-12-21"], "series": [{"name": "Europe", "values": [41200, 42800, 44100, 43900, 47200, 49800, 52100, 51700, 54300, 58900, 61200, 64800]}, {"name": "Americas", "values": [28400, 29100, 28800, 31200, 33400, 32900, 36100, 37800, 39200, 41800, 44700, 46100]}, {"name": "Asia", "values": [9800, 10400, 11900, 12300, 12100, 13800, 15200, 16900, 17400, 19100, 21800, 23400]}]}
```

```chart
{"type": "bar", "title": "Refunds by reason", "unit": "%", "x": ["Wrong size", "Late", "Damaged", "Changed mind", "Duplicate", "Other"], "series": [{"name": "Share", "values": [34, 22, 16, 14, 9, 5]}]}
```

```chart
{"type": "bar", "title": "Checkouts finished and left", "x": ["Jul", "Aug", "Sep", "Oct", "Nov", "Dec"], "series": [{"name": "Finished", "values": [8120, 8460, 9310, 11240, 12830, 13950]}, {"name": "Left", "values": [5230, 5110, 4480, 3920, 3610, 3380]}, {"name": "Failed", "values": [410, 388, 260, 142, 118, 97]}]}
```

```chart
{"type": "bar", "stacked": true, "title": "What a page load is made of", "unit": "ms", "x": ["Cart", "Address", "Shipping", "Payment", "Review"], "series": [{"name": "Server", "values": [120, 140, 610, 240, 130]}, {"name": "Network", "values": [90, 80, 110, 160, 85]}, {"name": "Drawing", "values": [180, 210, 260, 190, 170]}]}
```

```chart
{"type": "bar", "horizontal": true, "title": "Slowest calls", "subtitle": "95th percentile, last seven days", "unit": "ms", "x": ["POST /shipping/rates", "GET /cart", "POST /payment/confirm", "GET /addresses/suggest", "POST /orders"], "series": [{"name": "p95", "values": [1840, 620, 540, 310, 280]}]}
```

```chart
{"type": "bar", "title": "Change in margin", "subtitle": "Against the quarter before", "unit": "%", "x": ["Shirts", "Shoes", "Bags", "Hats", "Gifts"], "series": [{"name": "Margin", "values": [4.2, -1.8, 2.6, -3.4, 1.1]}]}
```

```chart
{"type": "line", "title": "Uptime", "unit": "%", "x": ["2026-01", "2026-02", "2026-03", "2026-04", "2026-05", "2026-06", "2026-07", "2026-08", "2026-09", "2026-10", "2026-11", "2026-12"], "series": [{"name": "Uptime", "values": [99.91, 99.94, 99.89, 99.95, 99.97, 99.93, 99.96, 99.98, 99.97, 99.62, 99.98, 99.99]}]}
```

## When people buy

```heatmap
{"title": "Orders by hour", "subtitle": "Average of the quarter", "rows": ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"], "columns": ["00", "02", "04", "06", "08", "10", "12", "14", "16", "18", "20", "22"], "values": [[8, 13, 9, 15, 14, 25, 33, 54, 66, 68, 67, 47], [15, 11, 16, 13, 12, 23, 31, 52, 64, 75, 65, 54], [13, null, 14, 11, 19, 21, 38, 50, 62, 73, 63, 52], [11, 16, 12, 9, 17, 19, 36, 48, 69, 71, 70, 50], [9, 14, 10, 16, 15, 26, 34, 46, 67, 69, 68, 48], [17, 16, 18, 35, 47, 68, 70, 69, 49, 38, 22, 12], [15, 14, 25, 33, 54, 66, 68, 67, 47, 36, 20, 19]]}
```

## How an order moves

```diagram
{"title": "From cart to parcel", "nodes": [{"id": "cart", "label": "Cart", "sub": "web and app", "group": "shop"}, {"id": "check", "label": "Checkout", "sub": "new", "group": "shop", "highlight": true}, {"id": "pay", "label": "Payments", "group": "services"}, {"id": "rates", "label": "Shipping rates", "sub": "three carriers", "group": "services"}, {"id": "orders", "label": "Orders", "group": "data"}, {"id": "ware", "label": "Warehouse", "sub": "prints labels", "group": "data"}], "groups": [{"id": "shop", "label": "Shop"}, {"id": "services", "label": "Services"}, {"id": "data", "label": "Records"}], "edges": [{"from": "cart", "to": "check"}, {"from": "check", "to": "pay", "label": "card"}, {"from": "check", "to": "rates", "label": "address"}, {"from": "pay", "to": "orders", "label": "paid"}, {"from": "rates", "to": "orders"}, {"from": "orders", "to": "ware", "label": "every minute"}]}
```

```checks
{"title": "Before the sale", "items": [{"label": "Load test at four times today's orders", "status": "pass", "note": "p95 stayed under 900 ms"}, {"label": "Refunds work without the old service", "status": "pass"}, {"label": "Shipping rates answer within a second", "status": "fail", "note": "1.8 s at the 95th percentile"}, {"label": "Stock counts agree with the warehouse", "status": "warn", "note": "two of 1,140 are off by one"}, {"label": "Backups restored this month", "status": "pass"}]}
```

## What to do next

1. Keep each carrier's rates for ten minutes: most carts ask for the same three.
2. Show the address form before the rates come, not after.

| Page | Before | Now | Change |
|---|---:|---:|---:|
| Cart | 1,420 ms | 390 ms | −73% |
| Shipping rates | 2,090 ms | 2,400 ms | +15% |
| Payment | 980 ms | 590 ms | −40% |

```ts
export async function rates(address: Address): Promise<Rate[]> {
  const key = `${address.country}:${address.postcode}`;
  return cache.get(key) ?? cache.set(key, await ask(address), { minutes: 10 });
}
```

> Nothing here needs a new service.

```chart
{"type": "line", "title": "Orders last week", "x": ["Mon", "Tue", "Wed"], "series": [{"name": "Web", "values": [412, 398]}, {"name": "App", "values": [201, 214, 190]}]}
```

```stats
{"tiles": [ {"label": "Orders", "value" }
```
