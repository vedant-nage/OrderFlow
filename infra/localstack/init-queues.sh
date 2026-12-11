#!/bin/sh
set -eu

ENDPOINT="${AWS_ENDPOINT_URL:-http://localstack:4566}"
REGION="${AWS_REGION:-us-east-1}"

create_queue() {
  QUEUE_NAME="$1"
  DLQ_NAME="$2"
  DLQ_URL="$(aws --endpoint-url "$ENDPOINT" --region "$REGION" sqs get-queue-url \
    --queue-name "$DLQ_NAME" --query QueueUrl --output text)"
  DLQ_ARN="$(aws --endpoint-url "$ENDPOINT" --region "$REGION" sqs get-queue-attributes \
    --queue-url "$DLQ_URL" --attribute-names QueueArn \
    --query Attributes.QueueArn --output text)"
  REDRIVE_POLICY="$(printf '{"deadLetterTargetArn":"%s","maxReceiveCount":"5"}' "$DLQ_ARN")"
  ATTRIBUTES="$(printf '{"VisibilityTimeout":"60","MessageRetentionPeriod":"1209600","RedrivePolicy":"%s"}' \
    "$(printf '%s' "$REDRIVE_POLICY" | sed 's/"/\\"/g')")"
  aws --endpoint-url "$ENDPOINT" --region "$REGION" sqs create-queue \
    --queue-name "$QUEUE_NAME" --attributes "$ATTRIBUTES" >/dev/null
}

for queue in orderflow-payments-dlq orderflow-notifications-dlq; do
  aws --endpoint-url "$ENDPOINT" --region "$REGION" sqs create-queue \
    --queue-name "$queue" --attributes MessageRetentionPeriod=1209600 >/dev/null
done

create_queue orderflow-payments orderflow-payments-dlq
create_queue orderflow-notifications orderflow-notifications-dlq
printf 'Created payment and notification queues with DLQs.\n'
