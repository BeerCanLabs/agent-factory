output "registry_repositories" {
  description = "Public image repositories, keyed by repository name."
  value       = { for k, r in aws_ecrpublic_repository.image : k => r.repository_uri }
}

output "codebuild_project" {
  value = aws_codebuild_project.release.name
}

output "sign_project" {
  value = aws_codebuild_project.sign.name
}

output "artifacts_bucket" {
  value = aws_s3_bucket.artifacts.bucket
}
