const databaseUrl = process.env.TEST_DATABASE_URL;
const LOCAL_HOSTS = ['localhost', '127.0.0.1', '[::1]'];

if (!databaseUrl || !LOCAL_HOSTS.includes(new URL(databaseUrl).hostname)) {
  throw new Error(
    'Os testes e2e APAGAM o banco. Defina TEST_DATABASE_URL com um Postgres local e descartável.',
  );
}

Object.assign(process.env, {
  DIRECT_URL: databaseUrl,
  DB_SSL: 'false',
  DB_SYNCHRONIZE: 'false',
  JWT_SECRET: 'segredo-somente-de-teste',
  STORAGE_ENDPOINT: 'http://127.0.0.1:1',
  STORAGE_REGION: 'teste',
  STORAGE_ACCESS_KEY_ID: 'teste',
  STORAGE_SECRET_ACCESS_KEY: 'teste',
  STORAGE_BUCKET: 'teste',
  STORAGE_PUBLIC_URL: 'http://127.0.0.1:1',
});
