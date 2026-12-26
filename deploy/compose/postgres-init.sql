-- One role and one schema per service. PostgreSQL looks in the schema named
-- after the role first, so services need no prefixes and cannot read each other.
CREATE ROLE orders    LOGIN PASSWORD 'rewind-local';
CREATE ROLE payments  LOGIN PASSWORD 'rewind-local';
CREATE ROLE inventory LOGIN PASSWORD 'rewind-local';

CREATE SCHEMA orders    AUTHORIZATION orders;
CREATE SCHEMA payments  AUTHORIZATION payments;
CREATE SCHEMA inventory AUTHORIZATION inventory;
