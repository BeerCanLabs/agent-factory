# §6.8 L4: a tag is written once. An image already published under this tag is the build of the same source and skills,
# so it is kept; only "no such image" leads to a push, and any other answer from the registry fails the build.
if found="$(aws ecr describe-images --registry-id "${ECR_REPO_URI%%.*}" --repository-name "${ECR_REPO_URI#*/}" --image-ids "imageTag=$IMAGE_TAG" 2>&1)"; then
  echo "$IMAGE_TAG is already published; keeping it"
elif [[ "$found" == *ImageNotFoundException* ]]; then
  docker push "$ECR_REPO_URI:$IMAGE_TAG" || exit 1
else
  echo "could not read the registry: $found"
  exit 1
fi
