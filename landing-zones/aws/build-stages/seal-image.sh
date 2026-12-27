# Publish stage (§6.8 L3, L4): turns the stored image into the one that is published, as $TARGET, and runs none of it.
# Reads image.tar.gz and, for an agent with skills, the composed skills/ context, in the current directory.
# Exit code: 9 = build_failed.
docker load -i image.tar.gz >/dev/null && docker image inspect agent-image:build >/dev/null || { echo "the test stage stored no image"; exit 9; }
# An ONBUILD instruction would run in this stage, so an image that carries one is refused.
case "$(docker image inspect -f '{{json .Config.OnBuild}}' agent-image:build)" in
  null|'[]'|'') ;;
  *) echo "ADMISSION REFUSED (build_failed): the image has ONBUILD instructions"; exit 9 ;;
esac
if [ ! -d skills ]; then mkdir skills && printf 'ARG BASE\nFROM $BASE\n' > skills/Dockerfile; fi
docker build --network none --label "org.opencontainers.image.revision=$GIT_COMMIT" --label "org.opencontainers.image.source=$REPO_URL" \
  --build-arg BASE=agent-image:build -t "$TARGET" skills || exit 9
