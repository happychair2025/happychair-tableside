# Tableside staging-only rebuild

Founder confirmed the production Supabase variables were restricted to Production and the staging URL and legacy anon key were saved for `staging/tableside` Preview. Trigger a fresh Vercel Preview build without changing application code. Verify the build guard passes, the resulting bundle connects only to staging project pfzkaqqgwxdkmkmksoiz, and the staging domain renders correctly before any safety testing.
