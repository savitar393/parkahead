@description('Azure region for alert resources')
param location string = resourceGroup().location

@description('Resource ID of the Azure Function App (Flex Consumption) to monitor')
param functionAppId string

@description('Resource ID of the Application Insights component')
param appInsightsId string

@description('Optional email address to receive Azure Monitor alert notifications')
param alertEmail string = ''

@description('Action Group name')
param actionGroupName string = 'ag-hdb-parking-ops'

resource actionGroup 'Microsoft.Insights/actionGroups@2023-01-01' = {
  name: actionGroupName
  location: 'global'
  properties: {
    groupShortName: 'HDBParkOps'
    enabled: true
    emailReceivers: empty(alertEmail)
      ? []
      : [
          {
            name: 'ops-email'
            emailAddress: alertEmail
            useCommonAlertSchema: true
          }
        ]
  }
}

resource failedRequestsAlert 'Microsoft.Insights/metricAlerts@2018-03-01' = {
  name: 'alert-hdb-func-failed-requests'
  location: 'global'
  properties: {
    description: 'Fires when func-hdb-parking records more than 3 failed HTTP or function requests within 15 minutes.'
    severity: 2
    enabled: true
    scopes: [
      appInsightsId
    ]
    evaluationFrequency: 'PT5M'
    windowSize: 'PT15M'
    criteria: {
      'odata.type': 'Microsoft.Azure.Monitor.SingleResourceMultipleMetricCriteria'
      allOf: [
        {
          name: 'FailedRequestsSpike'
          metricName: 'requests/failed'
          metricNamespace: 'microsoft.insights/components'
          operator: 'GreaterThan'
          threshold: 3
          timeAggregation: 'Count'
          criterionType: 'StaticThresholdCriterion'
        }
      ]
    }
    actions: [
      {
        actionGroupId: actionGroup.id
      }
    ]
  }
}

resource appInsightsExceptionAlert 'Microsoft.Insights/metricAlerts@2018-03-01' = {
  name: 'alert-hdb-func-exceptions'
  location: 'global'
  properties: {
    description: 'Fires when unhandled exceptions in Application Insights exceed 5 within 15 minutes (covers polling, inference, and drift checks).'
    severity: 2
    enabled: true
    scopes: [
      appInsightsId
    ]
    evaluationFrequency: 'PT5M'
    windowSize: 'PT15M'
    criteria: {
      'odata.type': 'Microsoft.Azure.Monitor.SingleResourceMultipleMetricCriteria'
      allOf: [
        {
          name: 'ExceptionCountSpike'
          metricName: 'exceptions/count'
          metricNamespace: 'microsoft.insights/components'
          operator: 'GreaterThan'
          threshold: 5
          timeAggregation: 'Count'
          criterionType: 'StaticThresholdCriterion'
        }
      ]
    }
    actions: [
      {
        actionGroupId: actionGroup.id
      }
    ]
  }
}

resource ingestionStallAlert 'Microsoft.Insights/metricAlerts@2018-03-01' = {
  name: 'alert-hdb-func-ingestion-stall'
  location: 'global'
  properties: {
    description: 'Fires when Flex Consumption OnDemandFunctionExecutionCount drops to 0 for 30 minutes (indicates 5-min HDB polling stopped).'
    severity: 1
    enabled: true
    scopes: [
      functionAppId
    ]
    evaluationFrequency: 'PT5M'
    windowSize: 'PT30M'
    criteria: {
      'odata.type': 'Microsoft.Azure.Monitor.SingleResourceMultipleMetricCriteria'
      allOf: [
        {
          name: 'ZeroExecutionsIn30m'
          metricName: 'OnDemandFunctionExecutionCount'
          metricNamespace: 'Microsoft.Web/sites'
          operator: 'LessThan'
          threshold: 1
          timeAggregation: 'Total'
          criterionType: 'StaticThresholdCriterion'
        }
      ]
    }
    actions: [
      {
        actionGroupId: actionGroup.id
      }
    ]
  }
}

output actionGroupId string = actionGroup.id
output failedRequestsAlertId string = failedRequestsAlert.id
output exceptionsAlertId string = appInsightsExceptionAlert.id
output ingestionStallAlertId string = ingestionStallAlert.id
output alertLocation string = location
