-- The Builder rows an app owner would have created in the dashboard: the owner, the app's public and
-- M2M (backend) clients, its sandbox Connect billing and one end user. No clearinghouse routes: those are
-- registered through the app's M2M route API after the sandbox tenant is bound.
BEGIN;
INSERT INTO users (id,oauth_provider,oauth_subject,created_at)
VALUES (:'owner','bootstrap',:'owner',now());
INSERT INTO oidc_clients (id,client_id,display_name,redirect_uris,created_at)
VALUES ('e2e-oidc',:'client','E2E client','[]',now());
INSERT INTO oidc_clients
(id,client_id,client_secret_hash,display_name,redirect_uris,allowed_scopes,grant_types,token_endpoint_auth_method,created_at)
VALUES ('e2e-m2m',:'m2m_client',:'m2m_hash','E2E backend','[]','','client_credentials','client_secret_basic',now());
INSERT INTO developer_apps (id,owner_id,oidc_client_id,m2m_oidc_client_id,name,created_at,updated_at)
VALUES (:'app',:'owner','e2e-oidc','e2e-m2m','E2E app',now(),now());
INSERT INTO app_billing_config
(id,client_id,stripe_connected_account_id,stripe_connect_status,stripe_livemode,billing_mode,created_at,updated_at)
VALUES ('e2e-billing',:'app',:'account','connected',false,'merchant',now(),now());
INSERT INTO app_users (id,client_id,external_user_id,created_at)
VALUES ('e2e-app-user',:'app',:'end_user',now());
COMMIT;
