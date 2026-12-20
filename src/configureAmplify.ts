import { Amplify } from "aws-amplify";
import outputs from "../amplify_outputs.json";

const appsyncGraphqlUrl = import.meta.env.VITE_APPSYNC_GRAPHQL_URL;

const baseConfig = appsyncGraphqlUrl
  ? {
      ...outputs,
      data: {
        ...outputs.data,
        url: appsyncGraphqlUrl,
      },
    }
  : outputs;

// Guest credentials come from the Cognito identity pool. amplify_outputs.json
// normally sets this, but keep it enabled so logged-out identityPool calls work.
const amplifyConfig = {
  ...baseConfig,
  auth: {
    ...baseConfig.auth,
    unauthenticated_identities_enabled: true,
  },
};

Amplify.configure(amplifyConfig);
