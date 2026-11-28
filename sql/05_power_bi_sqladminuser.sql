IF NOT EXISTS (
    SELECT 1
    FROM sys.credentials
    WHERE name = N'https://sthdbparking.dfs.core.windows.net/gold'
)
BEGIN
    CREATE CREDENTIAL [https://sthdbparking.dfs.core.windows.net/gold]
    WITH IDENTITY = 'Managed Identity';
END;