# PukiVN.com — Business & Analytics Dashboard

Dashboard tập trung dữ liệu kinh doanh cho **pukivn.com** (Haravan POS/Web, Tồn kho Q1 & Q5, GA4, Meta Ads, Công nợ Google Sheets, KQKD Google Drive).

## Thông tin hạ tầng Google Cloud & Firebase
- **Live URL**: https://pukivn-dashboard-243829486618.asia-south1.run.app
- **GCP Project ID**: `profound-shape-q3zd3`
- **Cloud Run Service**: `pukivn-dashboard` (region `asia-south1`)
- **Firestore Database ID**: `pukivn-dashboard-db`

## Chạy & chỉnh sửa trên máy Local
```bash
npm install
npm run build
npm start
```

## Deploy lại lên Cloud Run (sau khi chỉnh sửa trên Local)
```bash
npm run build
gcloud alpha run deploy pukivn-dashboard \
  --project="profound-shape-q3zd3" \
  --source . \
  --no-build \
  --base-image=nodejs22 \
  --run-upload \
  --region=asia-south1 \
  --allow-unauthenticated \
  --max=1 \
  --no-cpu-boost \
  --labels=managed-by=antigravity \
  --quiet
```
