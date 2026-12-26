-- One role and one schema per service. PostgreSQL looks in the schema named
-- after the role first, so services need no prefixes and cannot read each other.
CREATE ROLE orders    LOGIN PASSWORD 'rewind-local';
CREATE ROLE payments  LOGIN PASSWORD 'rewind-local';
CREATE ROLE inventory LOGIN PASSWORD 'rewind-local';

CREATE SCHEMA orders    AUTHORIZATION orders;
CREATE SCHEMA payments  AUTHORIZATION payments;
CREATE SCHEMA inventory AUTHORIZATION inventory;

-- For checks that need a recording index without starting Rewind's own database.
CREATE ROLE rewind LOGIN PASSWORD 'rewind-local';
CREATE SCHEMA rewind AUTHORIZATION rewind;

-- Replays run in a separate throwaway database. Its role cannot connect to the
-- shop, so resetting it can never touch live data.
CREATE ROLE replay LOGIN PASSWORD 'rewind-local';
CREATE DATABASE replay OWNER replay;
REVOKE CONNECT ON DATABASE shop FROM PUBLIC;
GRANT CONNECT ON DATABASE shop TO orders, payments, inventory, rewind;
