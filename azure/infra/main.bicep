@description('Primary Azure region for all HDB Parking Lakehouse & MLOps resources')
param location string = resourceGroup().location

@description('ADLS Gen2 Data Lake storage account name (globally unique, 3-24 lowercase alphanumeric)')
param dataLakeStorageName string = 'sthdbparking'

@description('Functions host & Azure ML workspace storage account name')
param functionsStorageName string = 'sthdbparkingfunc'

@description('Flex Consumption App Service Plan name')
param appServicePlanName string = 'ASP-rghdbparking-b152'

@description('Azure Functions Python v2 app name')
param functionAppName string = 'func-hdb-parking'

@description('Deployment package container name on functions storage account')
param deploymentContainerName string = 'app-package-func-hdb-parking-525003a'

@description('Application Insights resource name')
param appInsightsName string = 'func-hdb-parking'

@description('Event Grid System Topic name on ADLS Gen2 Bronze container')
param eventGridTopicName string = 'egt-hdb-live-bronze'

@description('RBAC-enabled Key Vault name required by Azure ML Workspace')
param keyVaultName string = 'kv-hdb-park-ea01'

@description('Azure Machine Learning workspace name (Basic SKU, zero ACR)')
param amlWorkspaceName string = 'aml-hdb-parking'

@description('Scale-to-zero CPU compute cluster name for LightGBM/HGB training')
param amlComputeName string = 'cpu-cluster'

@description('Azure Data Factory name for lakehouse ETL & closed-loop MLOps orchestration')
param dataFactoryName string = 'adf-hdb-parking'

@description('Azure Static Web App name for ParkAhead React/PWA frontend')
param staticWebAppName string = 'swa-hdb-parking'

@description('CORS allowed origin for Azure Functions HTTP API')
param corsOrigin string = '*'

@description('Enable optional Azure Monitor metric alerts (disabled by default to avoid unsolicited alert charges)')
param enableMonitoringAlerts bool = false

@description('Optional ops notification email when enableMonitoringAlerts is true')
param alertEmail string = ''

@secure()
@description('Optional HMAC-SHA256 signing secret for 12-hour bulk API session tokens')
param accessTokenSecret string = ''

// Built-in Azure RBAC Role Definition IDs
var roleStorageBlobDataContributor = subscriptionResourceId(
  'Microsoft.Authorization/roleDefinitions',
  'ba92f5b4-2d11-453d-a403-e96b0029c9fe'
)
var roleStorageBlobDataReader = subscriptionResourceId(
  'Microsoft.Authorization/roleDefinitions',
  '2a2b9908-6ea1-4ae2-8e65-a410df84e7d1'
)
var roleStorageQueueDataContributor = subscriptionResourceId(
  'Microsoft.Authorization/roleDefinitions',
  '974c5e8b-45b9-4653-ba55-5f855dd0fb88'
)
var roleKeyVaultAdministrator = subscriptionResourceId(
  'Microsoft.Authorization/roleDefinitions',
  '00482a5a-887f-4fb3-b363-3b7fe8e74483'
)
var roleAmlDataScientist = subscriptionResourceId(
  'Microsoft.Authorization/roleDefinitions',
  'f6c7c914-8db3-469d-8ca1-694a8f32e121'
)

var lakeContainers = [
  'bronze'
  'silver'
  'gold'
  'serving'
  'models'
  'quarantine'
  'synapse'
]

// ---------------------------------------------------------------------------
// 1. Storage Layer: ADLS Gen2 Data Lake (key auth disabled) + Functions Host Storage
// ---------------------------------------------------------------------------

resource dataLake 'Microsoft.Storage/storageAccounts@2023-05-01' = {
  name: dataLakeStorageName
  location: location
  sku: {
    name: 'Standard_LRS'
  }
  kind: 'StorageV2'
  properties: {
    isHnsEnabled: true
    allowSharedKeyAccess: false
    allowBlobPublicAccess: false
    minimumTlsVersion: 'TLS1_2'
    supportsHttpsTrafficOnly: true
  }
}

resource dataLakeBlobService 'Microsoft.Storage/storageAccounts/blobServices@2023-05-01' = {
  parent: dataLake
  name: 'default'
}

resource dataLakeContainers 'Microsoft.Storage/storageAccounts/blobServices/containers@2023-05-01' = [
  for cname in lakeContainers: {
    parent: dataLakeBlobService
    name: cname
    properties: {
      publicAccess: 'None'
    }
  }
]

resource funcStorage 'Microsoft.Storage/storageAccounts@2023-05-01' = {
  name: functionsStorageName
  location: location
  sku: {
    name: 'Standard_LRS'
  }
  kind: 'StorageV2'
  properties: {
    allowBlobPublicAccess: false
    minimumTlsVersion: 'TLS1_2'
    supportsHttpsTrafficOnly: true
  }
}

resource funcBlobService 'Microsoft.Storage/storageAccounts/blobServices@2023-05-01' = {
  parent: funcStorage
  name: 'default'
}

resource deploymentContainer 'Microsoft.Storage/storageAccounts/blobServices/containers@2023-05-01' = {
  parent: funcBlobService
  name: deploymentContainerName
  properties: {
    publicAccess: 'None'
  }
}

resource amlCodeContainer 'Microsoft.Storage/storageAccounts/blobServices/containers@2023-05-01' = {
  parent: funcBlobService
  name: 'azureml-code'
  properties: {
    publicAccess: 'None'
  }
}

resource funcQueueService 'Microsoft.Storage/storageAccounts/queueServices@2023-05-01' = {
  parent: funcStorage
  name: 'default'
}

resource availabilityQueue 'Microsoft.Storage/storageAccounts/queueServices/queues@2023-05-01' = {
  parent: funcQueueService
  name: 'hdb-availability'
}

// ---------------------------------------------------------------------------
// 2. Observability & Serverless Ingestion / Serving API (Flex Consumption)
// ---------------------------------------------------------------------------

resource appInsights 'Microsoft.Insights/components@2020-02-02' = {
  name: appInsightsName
  location: location
  kind: 'web'
  properties: {
    Application_Type: 'web'
  }
}

resource flexPlan 'Microsoft.Web/serverfarms@2023-12-01' = {
  name: appServicePlanName
  location: location
  kind: 'functionapp'
  sku: {
    name: 'FC1'
    tier: 'FlexConsumption'
  }
  properties: {
    reserved: true
  }
}

resource functionApp 'Microsoft.Web/sites@2023-12-01' = {
  name: functionAppName
  location: location
  kind: 'functionapp,linux'
  identity: {
    type: 'SystemAssigned'
  }
  properties: {
    serverFarmId: flexPlan.id
    httpsOnly: true
    functionAppConfig: {
      deployment: {
        storage: {
          type: 'blobContainer'
          value: '${funcStorage.properties.primaryEndpoints.blob}${deploymentContainerName}'
          authentication: {
            type: 'SystemAssignedIdentity'
          }
        }
      }
      scaleAndConcurrency: {
        maximumInstanceCount: 100
        instanceMemoryMB: 512
      }
      runtime: {
        name: 'python'
        version: '3.11'
      }
    }
    siteConfig: {
      minTlsVersion: '1.2'
      appSettings: [
        {
          name: 'AzureWebJobsStorage__accountName'
          value: funcStorage.name
        }
        {
          name: 'HdbQueue__queueServiceUri'
          value: funcStorage.properties.primaryEndpoints.queue
        }
        {
          name: 'HDB_BRONZE_ACCOUNT_URL'
          value: dataLake.properties.primaryEndpoints.blob
        }
        {
          name: 'HDB_CORS_ORIGIN'
          value: corsOrigin
        }
        {
          name: 'HDB_ACCESS_TOKEN_SECRET'
          value: accessTokenSecret
        }
        {
          name: 'APPLICATIONINSIGHTS_CONNECTION_STRING'
          value: appInsights.properties.ConnectionString
        }
      ]
    }
  }
  dependsOn: [
    deploymentContainer
    availabilityQueue
  ]
}

// Event-driven Bronze -> Queue trigger (zero polling overhead on Silver worker)
resource eventGridTopic 'Microsoft.EventGrid/systemTopics@2023-12-15-preview' = {
  name: eventGridTopicName
  location: location
  properties: {
    source: dataLake.id
    topicType: 'Microsoft.Storage.StorageAccounts'
  }
}

resource bronzeToQueueSub 'Microsoft.EventGrid/systemTopics/eventSubscriptions@2023-12-15-preview' = {
  parent: eventGridTopic
  name: 'hdb-bronze-to-queue'
  properties: {
    destination: {
      endpointType: 'StorageQueue'
      properties: {
        resourceId: funcStorage.id
        queueName: availabilityQueue.name
      }
    }
    filter: {
      includedEventTypes: [
        'Microsoft.Storage.BlobCreated'
      ]
      subjectBeginsWith: '/blobServices/default/containers/bronze/blobs/carpark_availability_live/'
      subjectEndsWith: '/snapshot.json'
      isSubjectCaseSensitive: true
      advancedFilters: [
        {
          operatorType: 'StringIn'
          key: 'data.api'
          values: [
            'PutBlob'
            'PutBlockList'
            'FlushWithClose'
          ]
        }
      ]
    }
    eventDeliverySchema: 'EventGridSchema'
  }
  dependsOn: [
    availabilityQueue
  ]
}

// ---------------------------------------------------------------------------
// 3. MLOps Platform: Key Vault (RBAC), Azure ML (Zero ACR) + Scale-to-Zero CPU, ADF
// ---------------------------------------------------------------------------

resource keyVault 'Microsoft.KeyVault/vaults@2023-07-01' = {
  name: keyVaultName
  location: location
  properties: {
    tenantId: subscription().tenantId
    sku: {
      family: 'A'
      name: 'standard'
    }
    enableRbacAuthorization: true
    enableSoftDelete: true
    softDeleteRetentionInDays: 90
  }
}

resource amlWorkspace 'Microsoft.MachineLearningServices/workspaces@2024-04-01' = {
  name: amlWorkspaceName
  location: location
  sku: {
    name: 'Basic'
    tier: 'Basic'
  }
  identity: {
    type: 'SystemAssigned'
  }
  properties: {
    friendlyName: 'HDB Parking Forecast ML'
    description: 'Cost-optimized Azure ML workspace for LightGBM v2 multi-horizon training, MLflow tracking, and conditional promotion (no ACR).'
    storageAccount: funcStorage.id
    keyVault: keyVault.id
    applicationInsights: appInsights.id
    publicNetworkAccess: 'Enabled'
  }
}

resource amlCpuCluster 'Microsoft.MachineLearningServices/workspaces/computes@2024-04-01' = {
  parent: amlWorkspace
  name: amlComputeName
  location: location
  identity: {
    type: 'SystemAssigned'
  }
  properties: {
    computeType: 'AmlCompute'
    description: 'Scale-to-zero 2-core CPU cluster (Standard_DS2_v2) for full-island LightGBM/HGB training.'
    properties: {
      vmSize: 'Standard_DS2_v2'
      vmPriority: 'Dedicated'
      scaleSettings: {
        minNodeCount: 0
        maxNodeCount: 1
        nodeIdleTimeBeforeScaleDown: 'PT3M'
      }
      enableNodePublicIp: true
    }
  }
}

resource dataFactory 'Microsoft.DataFactory/factories@2018-06-01' = {
  name: dataFactoryName
  location: location
  identity: {
    type: 'SystemAssigned'
  }
  properties: {
    publicNetworkAccess: 'Enabled'
  }
}

// ---------------------------------------------------------------------------
// 4. Web Frontend: ParkAhead React / PWA on Azure Static Web Apps (Free)
// ---------------------------------------------------------------------------

resource staticWebApp 'Microsoft.Web/staticSites@2023-12-01' = {
  name: staticWebAppName
  location: location
  sku: {
    name: 'Free'
    tier: 'Free'
  }
  properties: {}
}

// ---------------------------------------------------------------------------
// 5. Least-Privilege Managed Identity RBAC Assignments
// ---------------------------------------------------------------------------

// Function App MSI -> ADLS Gen2 Data Lake & Host Storage
resource rbacFuncLakeBlob 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: guid(dataLake.id, functionApp.id, roleStorageBlobDataContributor)
  scope: dataLake
  properties: {
    principalId: functionApp.identity.principalId
    principalType: 'ServicePrincipal'
    roleDefinitionId: roleStorageBlobDataContributor
  }
}

resource rbacFuncHostBlob 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: guid(funcStorage.id, functionApp.id, roleStorageBlobDataContributor)
  scope: funcStorage
  properties: {
    principalId: functionApp.identity.principalId
    principalType: 'ServicePrincipal'
    roleDefinitionId: roleStorageBlobDataContributor
  }
}

resource rbacFuncHostQueue 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: guid(funcStorage.id, functionApp.id, roleStorageQueueDataContributor)
  scope: funcStorage
  properties: {
    principalId: functionApp.identity.principalId
    principalType: 'ServicePrincipal'
    roleDefinitionId: roleStorageQueueDataContributor
  }
}

// AML Workspace MSI -> Workspace Storage & Key Vault
resource rbacAmlWsStorage 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: guid(funcStorage.id, amlWorkspace.id, roleStorageBlobDataContributor)
  scope: funcStorage
  properties: {
    principalId: amlWorkspace.identity.principalId
    principalType: 'ServicePrincipal'
    roleDefinitionId: roleStorageBlobDataContributor
  }
}

resource rbacAmlWsKv 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: guid(keyVault.id, amlWorkspace.id, roleKeyVaultAdministrator)
  scope: keyVault
  properties: {
    principalId: amlWorkspace.identity.principalId
    principalType: 'ServicePrincipal'
    roleDefinitionId: roleKeyVaultAdministrator
  }
}

// AML Compute MSI -> Container-scoped ADLS Gen2 (silver Reader, gold/models/serving Contributor) + AML MLflow
resource rbacAmlComputeHostStorage 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: guid(funcStorage.id, amlCpuCluster.id, roleStorageBlobDataContributor)
  scope: funcStorage
  properties: {
    principalId: amlCpuCluster.identity.principalId
    principalType: 'ServicePrincipal'
    roleDefinitionId: roleStorageBlobDataContributor
  }
}

resource rbacAmlComputeSilverRead 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: guid(dataLake.id, 'silver', amlCpuCluster.id, roleStorageBlobDataReader)
  scope: dataLakeContainers[1]
  properties: {
    principalId: amlCpuCluster.identity.principalId
    principalType: 'ServicePrincipal'
    roleDefinitionId: roleStorageBlobDataReader
  }
}

resource rbacAmlComputeGoldWrite 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: guid(dataLake.id, 'gold', amlCpuCluster.id, roleStorageBlobDataContributor)
  scope: dataLakeContainers[2]
  properties: {
    principalId: amlCpuCluster.identity.principalId
    principalType: 'ServicePrincipal'
    roleDefinitionId: roleStorageBlobDataContributor
  }
}

resource rbacAmlComputeServingWrite 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: guid(dataLake.id, 'serving', amlCpuCluster.id, roleStorageBlobDataContributor)
  scope: dataLakeContainers[3]
  properties: {
    principalId: amlCpuCluster.identity.principalId
    principalType: 'ServicePrincipal'
    roleDefinitionId: roleStorageBlobDataContributor
  }
}

resource rbacAmlComputeModelsWrite 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: guid(dataLake.id, 'models', amlCpuCluster.id, roleStorageBlobDataContributor)
  scope: dataLakeContainers[4]
  properties: {
    principalId: amlCpuCluster.identity.principalId
    principalType: 'ServicePrincipal'
    roleDefinitionId: roleStorageBlobDataContributor
  }
}

resource rbacAmlComputeScientist 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: guid(amlWorkspace.id, amlCpuCluster.id, roleAmlDataScientist)
  scope: amlWorkspace
  properties: {
    principalId: amlCpuCluster.identity.principalId
    principalType: 'ServicePrincipal'
    roleDefinitionId: roleAmlDataScientist
  }
}

// ADF MSI -> Read serving/ops/drift_report.json + Submit Azure ML Jobs
resource rbacAdfServingRead 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: guid(dataLake.id, 'serving', dataFactory.id, roleStorageBlobDataReader)
  scope: dataLakeContainers[3]
  properties: {
    principalId: dataFactory.identity.principalId
    principalType: 'ServicePrincipal'
    roleDefinitionId: roleStorageBlobDataReader
  }
}

resource rbacAdfAmlSubmit 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: guid(amlWorkspace.id, dataFactory.id, roleAmlDataScientist)
  scope: amlWorkspace
  properties: {
    principalId: dataFactory.identity.principalId
    principalType: 'ServicePrincipal'
    roleDefinitionId: roleAmlDataScientist
  }
}

// ---------------------------------------------------------------------------
// 6. Optional Azure Monitor Alerts (opt-in via enableMonitoringAlerts=true)
// ---------------------------------------------------------------------------

module monitoring 'modules/monitoring.bicep' = if (enableMonitoringAlerts) {
  name: 'hdb-parking-monitoring-alerts'
  params: {
    location: location
    functionAppId: functionApp.id
    appInsightsId: appInsights.id
    alertEmail: alertEmail
  }
}

// ---------------------------------------------------------------------------
// Outputs
// ---------------------------------------------------------------------------

output dataLakeBlobEndpoint string = dataLake.properties.primaryEndpoints.blob
output functionAppHostName string = functionApp.properties.defaultHostName
output staticWebAppHostname string = staticWebApp.properties.defaultHostname
output amlWorkspaceId string = amlWorkspace.id
output dataFactoryId string = dataFactory.id
