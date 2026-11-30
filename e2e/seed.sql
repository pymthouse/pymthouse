BEGIN;
INSERT INTO users (id,oauth_provider,oauth_subject,created_at)
VALUES ('e2e-owner','bootstrap','e2e-owner',now());
INSERT INTO oidc_clients (id,client_id,display_name,redirect_uris,created_at)
VALUES ('e2e-oidc','app_e2e','E2E client','[]',now());
INSERT INTO developer_apps (id,owner_id,oidc_client_id,name,created_at,updated_at)
VALUES ('e2e-app','e2e-owner','e2e-oidc','E2E app',now(),now());
INSERT INTO app_billing_config
(id,client_id,stripe_connected_account_id,stripe_connect_status,stripe_livemode,billing_mode,created_at,updated_at)
VALUES ('e2e-billing','e2e-app','acct_e2e','connected',false,'merchant',now(),now());
INSERT INTO app_users (id,client_id,external_user_id,created_at)
VALUES ('e2e-app-user','e2e-app','e2e-user',now());
INSERT INTO clearinghouse_payment_routes (app_id,client_id,end_user_id,livemode,grant_id,actor_id,allocation_id)
VALUES ('e2e-app','app_e2e','e2e-user',false,:'tenant','e2e-actor',:'allocation');
COMMIT;
