import { DuckDBInstance } from '@duckdb/node-api';

export async function openCrossSourceDuckDB(memoryMiB: number) {
  const instance = await DuckDBInstance.create(':memory:', {
    enable_external_access: 'false',
    autoload_known_extensions: 'false',
    autoinstall_known_extensions: 'false',
    max_temp_directory_size: '0B',
    memory_limit: `${memoryMiB}MiB`,
    threads: '1',
  });
  const connection = await instance.connect();
  try {
    await connection.run('SET lock_configuration = true');
    return { instance, connection };
  } catch (error) {
    connection.closeSync();
    instance.closeSync();
    throw error;
  }
}
