CREATE EXTENSION IF NOT EXISTS vector;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'agentmeal_system') THEN
    CREATE ROLE agentmeal_system WITH LOGIN PASSWORD 'agentmeal_system_dev' BYPASSRLS;
  ELSE
    ALTER ROLE agentmeal_system WITH LOGIN PASSWORD 'agentmeal_system_dev' BYPASSRLS;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'agentmeal_tenant') THEN
    CREATE ROLE agentmeal_tenant WITH LOGIN PASSWORD 'agentmeal_tenant_dev' NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS;
  ELSE
    ALTER ROLE agentmeal_tenant WITH LOGIN PASSWORD 'agentmeal_tenant_dev' NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS;
  END IF;
END
$$;

GRANT ALL PRIVILEGES ON DATABASE agentmeal TO agentmeal_system;
GRANT ALL ON SCHEMA public TO agentmeal_system;
ALTER SCHEMA public OWNER TO agentmeal_system;

GRANT USAGE ON SCHEMA public TO agentmeal_tenant;
